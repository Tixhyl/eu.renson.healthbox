/* eslint-disable max-classes-per-file */

'use strict';

const https = require('https');

const BASE_PATH = '/api/v1/thirdparty';
const DEFAULT_TIMEOUT = 8000;

// The Flux serves its third-party API over HTTPS with a self-signed certificate,
// so certificate validation has to be skipped (same as the Home Assistant integration).
const insecureAgent = new https.Agent({ rejectUnauthorized: false, keepAlive: false });

class FluxApiError extends Error {

  constructor(message, statusCode) {
    super(message);
    this.name = 'FluxApiError';
    this.statusCode = statusCode;
  }

}

/**
 * Client for the Renson Flux local third-party REST API.
 *
 * Endpoints (all under https://<ip>/api/v1/thirdparty, header X-API-Key):
 *  GET /global       -> general unit information, used to validate the connection
 *  GET /sensors      -> { data: { co2: { level }, voc: { level }, humidity: { level } } }
 *  GET /ventilation  -> { data: { mode, percent, limits: { lower_percent, upper_percent }, breeze: { enable } } }
 *  PUT /ventilation  -> { mode: 'automatic' }
 *                       { mode: 'manual', percent, timer }
 *                       { mode: 'manual', preset: 'minimum', timer }
 */
class FluxApi {

  constructor(ip, apiKey, { timeout = DEFAULT_TIMEOUT } = {}) {
    this.ip = (ip || '').trim();
    this.apiKey = (apiKey || '').trim();
    this.timeout = timeout;
  }

  request(method, endpoint, body) {
    return new Promise((resolve, reject) => {
      if (!this.ip) {
        reject(new FluxApiError('No IP address configured'));
        return;
      }

      const payload = body !== undefined ? JSON.stringify(body) : undefined;
      const headers = { Accept: 'application/json' };
      if (this.apiKey) headers['X-API-Key'] = this.apiKey;
      if (payload !== undefined) {
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = Buffer.byteLength(payload);
      }

      const req = https.request({
        host: this.ip,
        port: 443,
        path: `${BASE_PATH}${endpoint}`,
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
          if (res.statusCode < 200 || res.statusCode >= 300) {
            const reason = (res.statusCode === 401 || res.statusCode === 403) ? 'Invalid API key' : `HTTP ${res.statusCode}`;
            reject(new FluxApiError(`${reason} on ${method} ${endpoint}${raw ? `: ${raw.slice(0, 200)}` : ''}`, res.statusCode));
            return;
          }
          if (!raw) {
            resolve({});
            return;
          }
          try {
            resolve(JSON.parse(raw));
          } catch (err) {
            // Some PUT calls may answer with an empty/plain body; that's still a success.
            resolve({ raw });
          }
        });
      });

      req.on('timeout', () => req.destroy(new FluxApiError(`Timeout on ${method} ${endpoint}`)));
      req.on('error', (err) => reject(err instanceof FluxApiError ? err : new FluxApiError(err.message)));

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

  async setMinimum(timer) {
    return this.setVentilation({ mode: 'manual', preset: 'minimum', timer: Math.round(timer) });
  }

  /**
   * Checks whether something at this IP answers like a Flux third-party API,
   * without needing an API key. Any HTTP answer from the endpoint (200/401/403)
   * counts; 404 or a network error does not.
   */
  static async probe(ip, timeout = 3000) {
    const api = new FluxApi(ip, '', { timeout });
    try {
      await api.request('GET', '/global');
      return true;
    } catch (err) {
      return err.statusCode === 401 || err.statusCode === 403;
    }
  }

}

module.exports = { FluxApi, FluxApiError };
