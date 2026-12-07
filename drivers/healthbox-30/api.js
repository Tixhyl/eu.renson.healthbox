/* eslint-disable max-classes-per-file */

'use strict';

const http = require('http');

/** Shows only the start and end of a key, so logs never contain the whole key. */
function maskKey(key) {
  if (!key) return '<none>';
  const text = String(key);
  if (text.length <= 4) return `**** (${text.length} chars)`;
  return `${text.slice(0, 2)}${'*'.repeat(Math.max(4, text.length - 4))}${text.slice(-2)} (${text.length} chars)`;
}

function networkHint(code) {
  switch (code) {
    case 'ECONNREFUSED': return 'the address answers but refuses HTTP, so it may not be a Healthbox';
    case 'EHOSTUNREACH':
    case 'ENETUNREACH': return 'no device at this address, the Healthbox may have a new IP';
    case 'ECONNABORTED':
    case 'ETIMEDOUT': return 'no answer in time, the Healthbox may be offline or have a new IP';
    case 'ECONNRESET': return 'the connection was dropped';
    default: return '';
  }
}

class HealthboxApiError extends Error {

  constructor(message, { statusCode, code, body } = {}) {
    super(message);
    this.name = 'HealthboxApiError';
    this.statusCode = statusCode;
    this.code = code;
    this.body = body;
  }

}

/**
 * Local HTTP API of the Renson Healthbox 3.0.
 * Reading uses the v2 API (it includes the room sensors once an API key is active),
 * boost commands use the documented v1 endpoint.
 */
class HealthboxApi {

  constructor(ip, { timeout = 10000, log = () => {}, verbose = false } = {}) {
    this.ip = ip;
    this.timeout = timeout;
    this.log = log;
    this.verbose = verbose;
  }

  /**
   * One HTTP request with Node's own http module (axios used ~16 MB of memory for this).
   * body: an object (sent as JSON) or an already serialised string. Resolves with the parsed JSON
   * (or the text when it is not JSON); a non-2xx status or a network error throws a HealthboxApiError.
   */
  async request(method, path, body, { timeout = this.timeout, quiet = false } = {}) {
    const url = `http://${this.ip}${path}`;
    const started = Date.now();
    let response;
    try {
      response = await this.send(method, url, body, timeout);
    } catch (err) {
      const hint = networkHint(err.code);
      throw new HealthboxApiError(
        `${method} ${url} failed after ${Date.now() - started}ms: ${err.code || ''} ${err.message}${hint ? ` (${hint})` : ''}`.replace(/\s+/g, ' '),
        { code: err.code },
      );
    }
    if (this.verbose && !quiet) {
      this.log(`[API] ${method} ${path} -> ${response.status} in ${Date.now() - started}ms: ${response.text.slice(0, 1500)}`);
    }
    let data = response.text;
    try {
      data = response.text ? JSON.parse(response.text) : '';
    } catch (err) { /* not JSON: keep the text */ }
    if (response.status < 200 || response.status >= 300) {
      throw new HealthboxApiError(`${method} ${path} answered HTTP ${response.status}`, { statusCode: response.status, body: data });
    }
    return data;
  }

  send(method, url, body, timeout) {
    return new Promise((resolve, reject) => {
      let payload;
      if (body !== undefined) payload = typeof body === 'string' ? body : JSON.stringify(body);
      const headers = { Accept: 'application/json' };
      if (payload !== undefined) {
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = Buffer.byteLength(payload);
      }
      const req = http.request(url, { method, headers }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
        res.on('error', reject);
      });
      req.setTimeout(timeout, () => {
        const err = new Error(`timeout of ${timeout}ms exceeded`);
        err.code = 'ETIMEDOUT';
        req.destroy(err);
      });
      req.on('error', reject);
      if (payload !== undefined) req.write(payload);
      req.end();
    });
  }

  /** Everything the Healthbox knows: device info, rooms with their sensors, the global air quality. */
  getCurrent() {
    return this.request('GET', '/v2/api/data/current');
  }

  /** rpm, flow and power of the ventilation unit. */
  getFan() {
    return this.request('GET', '/v2/device/fan');
  }

  /** Errors the Healthbox currently reports (a list). */
  getErrors() {
    return this.request('GET', '/v2/device/error');
  }

  /** General unit information, including the firmware version. */
  getCoreGlobal() {
    return this.request('GET', '/renson_core/v2/global');
  }

  /** { enable, level, timeout, remaining } for one room. */
  getBoost(roomId) {
    return this.request('GET', `/v2/api/boost/${roomId}`);
  }

  /** payload: { enable, level (percent), timeout (seconds) } */
  setBoost(roomId, payload) {
    return this.request('PUT', `/v1/api/boost/${roomId}`, payload);
  }

  /** { state: 'valid' | 'validating' | 'invalid' | ... } */
  getKeyStatus() {
    return this.request('GET', '/v2/api/api_key/status');
  }

  setKey(key) {
    return this.request('POST', '/v2/api/api_key', JSON.stringify(key));
  }

  /**
   * Makes sure the Healthbox accepts the API key that unlocks the room sensors.
   * Only sends the key when the Healthbox does not already report a valid one.
   * Resolves with 'valid', 'invalid' or 'none'; network errors are thrown.
   */
  async ensureKey(key, { wait = 2000, attempts = 8, force = false } = {}) {
    if (!key) return 'none';
    let uploaded = false;
    if (force) {
      // A key the user just entered: send it even if the Healthbox already has a valid (older) key.
      this.log(`[Key] Sending new API key ${maskKey(key)}`);
      await this.setKey(key);
      uploaded = true;
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
    for (let attempt = 1; attempt <= attempts; attempt++) {
      const status = await this.getKeyStatus();
      const state = status && status.state;
      this.log(`[Key] Status attempt ${attempt}: ${state}`);
      if (state === 'valid') return 'valid';
      if (state !== 'validating') {
        if (uploaded) return 'invalid';
        this.log(`[Key] Sending API key ${maskKey(key)}`);
        await this.setKey(key);
        uploaded = true;
      }
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
    this.log('[Key] Healthbox still validating the key, giving up for now');
    return 'invalid';
  }

}

/** Pulls the warranty number (the id Homey knows the Healthbox by) out of /data/current. */
function warrantyNumberOf(current) {
  if (!current || typeof current !== 'object') return undefined;
  const candidates = [current.warranty_number, current.global && current.global.warranty_number];
  const found = candidates.find((value) => value !== undefined && value !== null && String(value).trim() !== '');
  return found !== undefined ? String(found).trim() : undefined;
}

function deviceNameOf(current) {
  try {
    const name = current.global.parameter['device name'].value;
    return name && String(name).trim() ? String(name).trim() : undefined;
  } catch (err) {
    return undefined;
  }
}

/**
 * Rooms of /data/current as [{ id, name, data }].
 * The id is the key of current.room, exactly as v1.5.x paired and looked up rooms
 * (store id = key, data = current.room[key]), so existing devices keep matching.
 */
function roomsOf(current) {
  if (!current || !current.room || typeof current.room !== 'object') return [];
  return Object.entries(current.room)
    .filter(([, room]) => room && typeof room === 'object')
    .map(([id, room]) => ({ id: String(id), name: room.name, data: room }));
}

module.exports = {
  HealthboxApi, HealthboxApiError, maskKey, warrantyNumberOf, deviceNameOf, roomsOf,
};
