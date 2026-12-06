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

/** Like pick(), but also says which key was used (for the diagnostics log). */
function pickWithKey(obj, keys) {
  if (!obj || typeof obj !== 'object') return {};
  for (const key of keys) {
    if (obj[key] !== undefined && obj[key] !== null && String(obj[key]).trim() !== '') {
      return { key, value: String(obj[key]).trim() };
    }
  }
  return {};
}

/**
 * Sends the Renson UDP discovery broadcast (the same one Renson's own tools and
 * the Healthbox driver use) and collects every reply.
 * Resolves with [{ ip, type, name, id, raw }].
 */
function broadcast({ duration = 5000, log = () => {} } = {}) {
  return new Promise((resolve) => {
    const found = new Map();
    const started = Date.now();
    let socket;
    let finished = false;

    const finish = (reason) => {
      if (finished) return;
      finished = true;
      try {
        socket.close();
      } catch (err) { /* already closed */ }
      log(`[Discovery] UDP listening stopped (${reason}) after ${Date.now() - started}ms, ${found.size} Renson device(s) answered`);
      resolve([...found.values()]);
    };

    try {
      socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    } catch (err) {
      log('[Discovery] Could not create UDP socket:', err.code || '', err.message);
      resolve([]);
      return;
    }

    socket.on('error', (err) => {
      log('[Discovery] UDP socket error:', err.code || '', err.message);
      finish('socket error');
    });

    socket.on('message', (msg, rinfo) => {
      const text = msg.toString();
      let json = {};
      try {
        json = JSON.parse(text);
      } catch (err) {
        log(`[Discovery] Non-JSON reply from ${rinfo.address}:${rinfo.port} (${msg.length} bytes): ${text.slice(0, 500)}`);
      }
      // Log every reply in full: this is what tells us how a Flux identifies itself.
      log(`[Discovery] Reply from ${rinfo.address}:${rinfo.port} after ${Date.now() - started}ms: ${text.slice(0, 1500)}`);

      const ip = pick(json, ['IP', 'ip']) || rinfo.address;
      if (found.has(ip)) {
        log(`[Discovery] Duplicate reply for ${ip}, ignored`);
        return;
      }
      if (ip !== rinfo.address) log(`[Discovery] Note: reply sent from ${rinfo.address} but reports IP ${ip}`);
      const idInfo = pickWithKey(json, ['warranty_number', 'WarrantyNumber', 'serial', 'serial_number', 'MAC', 'mac']);
      const entry = {
        ip,
        type: pick(json, ['Device', 'device', 'type']) || '',
        name: pick(json, ['Description', 'description', 'name']),
        // e.g. {"Device":"FLUX","subtype":"FLUX 650 WALL","Firmwareversion":"2.8.2","serial":"...","warranty_number":"..."}
        model: pick(json, ['subtype', 'Subtype', 'model']),
        firmware: pick(json, ['Firmwareversion', 'FirmwareVersion', 'firmware']),
        serial: pick(json, ['serial', 'Serial', 'serial_number']),
        id: idInfo.value,
        raw: json,
      };
      log(`[Discovery] Parsed: ip=${entry.ip}, type=${entry.type || '<none>'}, `
        + `name=${entry.name || '<none>'}, model=${entry.model || '<none>'}, firmware=${entry.firmware || '<none>'}, id=${entry.id || '<none>'}${idInfo.key ? ` (from "${idInfo.key}")` : ''}`);
      found.set(ip, entry);
    });

    socket.bind(() => {
      try {
        const address = socket.address();
        log(`[Discovery] UDP socket bound on ${address.address}:${address.port}`);
        socket.setBroadcast(true);
        const message = Buffer.from(DISCOVERY_MESSAGE);
        socket.send(message, 0, message.length, DISCOVERY_PORT, '255.255.255.255', (err) => {
          if (err) log('[Discovery] Broadcast send failed:', err.code || '', err.message);
          else log(`[Discovery] Broadcast "${DISCOVERY_MESSAGE}" sent to 255.255.255.255:${DISCOVERY_PORT}, listening ${duration}ms`);
        });
      } catch (err) {
        log('[Discovery] Broadcast failed:', err.code || '', err.message);
      }
    });

    setTimeout(() => finish('timeout'), duration);
  });
}

/**
 * Finds Renson Flux units on the LAN:
 * 1. Renson UDP broadcast to find Renson devices,
 * 2. probes each non-Healthbox reply for the Flux third-party HTTPS API.
 * A reply whose type mentions "FLUX" is always kept, even if the probe fails.
 */
async function discoverFluxDevices({ duration = 5000, log = () => {} } = {}) {
  log('[Discovery] Starting Renson Flux discovery');
  const replies = await broadcast({ duration, log });

  const candidates = replies.filter((r) => {
    if (NON_FLUX_TYPES.includes(String(r.type).toUpperCase())) {
      log(`[Discovery] Skipping ${r.ip}: type "${r.type}" is not a Flux`);
      return false;
    }
    return true;
  });

  const results = await Promise.all(candidates.map(async (candidate) => {
    const looksLikeFlux = /FLUX/i.test(candidate.type);
    log(`[Discovery] Probing ${candidate.ip} (type "${candidate.type || '<none>'}") for the Flux third-party API`);
    const answers = await FluxApi.probe(candidate.ip, 3000, log).catch((err) => {
      log(`[Discovery] Probe of ${candidate.ip} threw: ${err.message}`);
      return false;
    });
    const keep = answers || looksLikeFlux;
    log(`[Discovery] ${candidate.ip}: Flux API ${answers ? 'FOUND' : 'not found'}, type ${looksLikeFlux ? 'mentions' : 'does not mention'} FLUX -> ${keep ? 'offered for pairing' : 'ignored'}`);
    return keep ? candidate : null;
  }));

  const flux = results.filter(Boolean);
  log(`[Discovery] Done: ${flux.length} Flux candidate(s): ${flux.map((d) => d.ip).join(', ') || 'none'}`);
  return flux;
}

module.exports = {
  discoverFluxDevices, broadcast, pick, pickWithKey,
};
