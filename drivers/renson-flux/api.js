/* eslint-disable max-classes-per-file */

'use strict';

const https = require('https');

const BASE_PATH = '/api/v1/thirdparty';
const DEFAULT_TIMEOUT = 8000;

// The Flux serves its third-party API over HTTPS with a self-signed certificate,
// so certificate validation has to be skipped (same as the Home Assistant integration).
const insecureAgent = new https.Agent({ rejectUnauthorized: false, keepAlive: false });

class FluxApiError extends Error {

  constructor(message, { statusCode, code, body } = {}) {
    super(message);
    this.name = 'FluxApiError';
    this.statusCode = statusCode;
    this.code = code;
    this.body = body;
  }

}

const MAX_LOGGED_BODY = 1500;

function truncate(text, max = MAX_LOGGED_BODY) {
  if (text === undefined || text === null) return '';
  const str = typeof text === 'string' ? text : JSON.stringify(text);
  return str.length > max ? `${str.slice(0, max)}... (${str.length} chars)` : str;
}

/**
 * Masks an API key for logging: keeps the first and last 2 characters and the length,
 * which is enough to spot typos, spaces or a wrong key without leaking it.
 */
function maskKey(key) {
  if (!key) return '<empty>';
  const k = String(key);
  if (k.length <= 4) return `${'*'.repeat(k.length)} (${k.length} chars)`;
  return `${k.slice(0, 2)}${'*'.repeat(k.length - 4)}${k.slice(-2)} (${k.length} chars)`;
}

/** Turns low-level network error codes into a hint for the diagnostics log. */
function networkHint(err) {
  const text = `${err.code || ''} ${err.message || ''}`;
  if (/ECONNREFUSED/.test(text)) return 'nothing listens on port 443 at this IP (wrong IP, or not a Flux / API disabled?)';
  if (/EHOSTUNREACH|ENETUNREACH/.test(text)) return 'host unreachable (wrong IP, other subnet/VLAN, or unit offline?)';
  if (/ETIMEDOUT|Timeout/i.test(text)) return 'no answer in time (unit offline, firewall, or wrong IP?)';
  if (/ECONNRESET|socket hang up/i.test(text)) return 'connection closed by the unit (busy, or firmware without third-party API?)';
  if (/EPROTO|wrong version number|SSL|TLS/i.test(text)) return 'TLS handshake failed (unit may not speak HTTPS on 443, firmware older than 2.6.5?)';
  if (/ENOTFOUND|EAI_AGAIN/.test(text)) return 'address could not be resolved';
  return '';
}

/**
 * Client for the Renson Flux local third-party REST API.
 *
 * Endpoints (all under https://<ip>/api/v1/thirdparty, header X-API-Key):
 *  GET /global       -> general unit information, used to validate the connection
 *  GET /sensors      -> { data: { co2: { level }, voc: { level }, humidity: { level } } }
 *  GET /ventilation  -> { data: { mode, percent, limits: { lower_percent, upper_percent }, breeze: { enable } } }
 *  PUT /ventilation  -> { mode: 'automatic' }
 *                       { mode: 'manual', percent, timer }   (HTTP 400 when percent is outside limits, never above 100)
 *                       { mode: 'manual', preset: 'minimum' | 'maximum', timer }
 *                       timer is in minutes, but a tester's unit showed 120 minutes whatever was sent,
 *                       so device.js keeps the time itself and sends 'automatic' at the end.
 *
 * Options:
 *  log      - function used for logging (e.g. device.log); no logging when omitted
 *  verbose  - also log successful GET response bodies (pairing / diagnostics).
 *             Writes, failures and non-JSON answers are always logged.
 */
class FluxApi {

  constructor(ip, apiKey, { timeout = DEFAULT_TIMEOUT, log, verbose = false } = {}) {
    this.ip = (ip || '').trim();
    this.apiKey = (apiKey || '').trim();
    this.timeout = timeout;
    this.log = typeof log === 'function' ? log : () => {};
    this.verbose = verbose;
    // When true, failed GETs are not logged (used by the device to throttle logs while a unit stays offline).
    this.quiet = false;
  }

  describe() {
    return `ip=${this.ip || '<empty>'}, key=${maskKey(this.apiKey)}, timeout=${this.timeout}ms`;
  }

  /**
   * @param {string} endpoint path below /api/v1/thirdparty, or a full path when absolute is true
   */
  request(method, endpoint, body, { absolute = false } = {}) {
    const fullPath = absolute ? endpoint : `${BASE_PATH}${endpoint}`;
    return new Promise((resolve, reject) => {
      const tag = `[Flux API ${this.ip || '?'}]`;
      if (!this.ip) {
        this.log(`${tag} ${method} ${endpoint} skipped: no IP address configured`);
        reject(new FluxApiError('No IP address configured', { code: 'NO_IP' }));
        return;
      }

      const started = Date.now();
      const payload = body !== undefined ? JSON.stringify(body) : undefined;
      const headers = { Accept: 'application/json' };
      if (this.apiKey) headers['X-API-Key'] = this.apiKey;
      if (payload !== undefined) {
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = Buffer.byteLength(payload);
      }

      const isWrite = method !== 'GET';
      if (isWrite || this.verbose) {
        this.log(`${tag} -> ${method} https://${this.ip}${fullPath} key=${maskKey(this.apiKey)}${payload ? ` body=${payload}` : ''}`);
      }

      const req = https.request({
        host: this.ip,
        port: 443,
        path: fullPath,
        method,
        headers,
        agent: insecureAgent,
        timeout: this.timeout,
      }, (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          raw += chunk;
        });
        res.on('end', () => {
          const ms = Date.now() - started;
          const meta = `HTTP ${res.statusCode} in ${ms}ms, content-type=${res.headers['content-type'] || '-'}${res.headers.server ? `, server=${res.headers.server}` : ''}`;

          if (res.statusCode < 200 || res.statusCode >= 300) {
            let reason = `HTTP ${res.statusCode}`;
            if (res.statusCode === 401 || res.statusCode === 403) reason = 'Invalid API key';
            else if (res.statusCode === 404) reason = 'Endpoint not found (firmware without third-party API?)';
            if (isWrite || !this.quiet) this.log(`${tag} <- ${method} ${endpoint} FAILED: ${meta}, body=${truncate(raw) || '<empty>'}`);
            reject(new FluxApiError(`${reason} on ${method} ${endpoint}${raw ? `: ${raw.slice(0, 200)}` : ''}`, { statusCode: res.statusCode, body: raw }));
            return;
          }

          if (!raw) {
            if (isWrite || this.verbose) this.log(`${tag} <- ${method} ${endpoint} OK: ${meta}, empty body`);
            resolve({});
            return;
          }

          let parsed;
          try {
            parsed = JSON.parse(raw);
          } catch (err) {
            // Some PUT calls may answer with a plain body; that's still a success.
            this.log(`${tag} <- ${method} ${endpoint} OK but body is not JSON (${err.message}): ${meta}, body=${truncate(raw)}`);
            resolve({ raw });
            return;
          }
          if (isWrite || this.verbose) this.log(`${tag} <- ${method} ${endpoint} OK: ${meta}, body=${truncate(raw)}`);
          resolve(parsed);
        });
      });

      req.on('timeout', () => req.destroy(new FluxApiError(`Timeout after ${this.timeout}ms on ${method} ${endpoint}`, { code: 'ETIMEDOUT' })));
      req.on('error', (err) => {
        const ms = Date.now() - started;
        const hint = networkHint(err);
        if (isWrite || !this.quiet) this.log(`${tag} <- ${method} ${endpoint} NETWORK ERROR after ${ms}ms: ${err.code || '-'} ${err.message}${hint ? ` -> ${hint}` : ''}`);
        reject(err instanceof FluxApiError ? err : new FluxApiError(err.message, { code: err.code }));
      });

      if (payload !== undefined) req.write(payload);
      req.end();
    });
  }

  static unwrap(response) {
    if (response && typeof response === 'object' && response.data && typeof response.data === 'object') {
      return response.data;
    }
    return response || {};
  }

  /**
   * Diagnostics only: GETs a path outside the documented third-party API (with the
   * normal API key) and returns { status, body } instead of throwing. Used to find out
   * whether the unit exposes live fan data that the third-party API leaves out.
   */
  async explore(path) {
    try {
      const body = await this.request('GET', path, undefined, { absolute: true });
      return { status: 200, body };
    } catch (err) {
      return { status: err.statusCode || err.code || 'error', body: err.body || err.message };
    }
  }

  async getGlobal() {
    return FluxApi.unwrap(await this.request('GET', '/global'));
  }

  async getSensors() {
    return FluxApi.unwrap(await this.request('GET', '/sensors'));
  }

  async getVentilation() {
    return FluxApi.unwrap(await this.request('GET', '/ventilation'));
  }

  async setVentilation(payload) {
    return this.request('PUT', '/ventilation', payload);
  }

  async setAutomatic() {
    return this.setVentilation({ mode: 'automatic' });
  }

  async setManual(percent, timer) {
    return this.setVentilation({ mode: 'manual', percent: Math.round(percent), timer: Math.round(timer) });
  }

  /** preset: 'minimum' or 'maximum' */
  async setPreset(preset, timer) {
    return this.setVentilation({ mode: 'manual', preset, timer: Math.round(timer) });
  }

  /**
   * Checks whether something at this IP answers like a Flux third-party API,
   * without needing an API key. Any HTTP answer from the endpoint (200/401/403)
   * counts; 404 or a network error does not.
   */
  static async probe(ip, timeout = 3000, log) {
    const api = new FluxApi(ip, '', { timeout, log, verbose: true });
    try {
      await api.request('GET', '/global');
      return true;
    } catch (err) {
      return err.statusCode === 401 || err.statusCode === 403;
    }
  }

}

module.exports = { FluxApi, FluxApiError, maskKey };
