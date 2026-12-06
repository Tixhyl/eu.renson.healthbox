'use strict';

const dgram = require('dgram');
const { FluxApi } = require('./api');

const DISCOVERY_PORT = 49152;
const DISCOVERY_MESSAGE = 'RENSON_DEVICE/JSON?';

// Device types that answer the Renson broadcast but are certainly not a Flux.
const NON_FLUX_TYPES = ['HEALTHBOX3'];

function pick(obj, keys) {
  if (!obj || typeof obj !== 'object') return undefined;
  for (const key of keys) {
    if (obj[key] !== undefined && obj[key] !== null && String(obj[key]).trim() !== '') {
      return String(obj[key]).trim();
    }
  }
  return undefined;
}

/**
 * Sends the Renson UDP discovery broadcast (the same one Renson's own tools and
 * the Healthbox driver use) and collects every reply.
 * Resolves with [{ ip, type, name, id, raw }].
 */
function broadcast({ duration = 5000, log = () => {} } = {}) {
  return new Promise((resolve) => {
    const found = new Map();
    let socket;

    const finish = () => {
      try {
        socket.close();
      } catch (err) { /* already closed */ }
      resolve([...found.values()]);
    };

    try {
      socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    } catch (err) {
      log('Discovery: could not create socket', err.message);
      resolve([]);
      return;
    }

    socket.on('error', (err) => {
      log('Discovery: socket error', err.message);
      finish();
    });

    socket.on('message', (msg, rinfo) => {
      let json = {};
      try {
        json = JSON.parse(msg.toString());
      } catch (err) {
        // Not JSON, still remember the sender
      }
      const ip = pick(json, ['IP', 'ip']) || rinfo.address;
      if (found.has(ip)) return;
      const entry = {
        ip,
        type: pick(json, ['Device', 'device', 'type']) || '',
        name: pick(json, ['Description', 'description', 'name']),
        id: pick(json, ['warranty_number', 'WarrantyNumber', 'serial', 'serial_number', 'MAC', 'mac']),
        raw: json,
      };
      log('Discovery: reply from', ip, JSON.stringify(json));
      found.set(ip, entry);
    });

    socket.bind(() => {
      try {
        socket.setBroadcast(true);
        const message = Buffer.from(DISCOVERY_MESSAGE);
        socket.send(message, 0, message.length, DISCOVERY_PORT, '255.255.255.255', (err) => {
          if (err) log('Discovery: send failed', err.message);
        });
      } catch (err) {
        log('Discovery: broadcast failed', err.message);
      }
    });

    setTimeout(finish, duration);
  });
}

/**
 * Finds Renson Flux units on the LAN:
 * 1. Renson UDP broadcast to find Renson devices,
 * 2. probes each non-Healthbox reply for the Flux third-party HTTPS API.
 * A reply whose type mentions "FLUX" is always kept, even if the probe fails.
 */
async function discoverFluxDevices({ duration = 5000, log = () => {} } = {}) {
  const replies = await broadcast({ duration, log });
  const candidates = replies.filter((r) => !NON_FLUX_TYPES.includes(String(r.type).toUpperCase()));

  const results = await Promise.all(candidates.map(async (candidate) => {
    const looksLikeFlux = /FLUX/i.test(candidate.type);
    const answers = await FluxApi.probe(candidate.ip).catch(() => false);
    log('Discovery: probe', candidate.ip, candidate.type, answers ? 'has Flux API' : 'no Flux API');
    return (answers || looksLikeFlux) ? candidate : null;
  }));

  return results.filter(Boolean);
}

module.exports = { discoverFluxDevices, broadcast, pick };
