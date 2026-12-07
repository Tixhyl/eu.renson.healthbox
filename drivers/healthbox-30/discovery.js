'use strict';

const dgram = require('dgram');

const DISCOVERY_PORT = 49152;
const DISCOVERY_MESSAGE = 'RENSON_DEVICE/JSON?';

function text(value) {
  return value !== undefined && value !== null && String(value).trim() !== '' ? String(value).trim() : undefined;
}

/**
 * Renson UDP discovery (documented in "HB3 third party API").
 * Broadcasts "RENSON_DEVICE/JSON?" and resolves with every Healthbox 3.0 that answers:
 * [{ id (warranty number), ip, name, firmware, serial, mac, raw }].
 */
function discoverHealthboxes({ duration = 5000, log = () => {} } = {}) {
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
      log(`[Discovery] Stopped (${reason}) after ${Date.now() - started}ms, ${found.size} Healthbox(es): ${[...found.values()].map((h) => `${h.ip} (${h.id})`).join(', ') || 'none'}`);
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
      const raw = msg.toString();
      let json;
      try {
        json = JSON.parse(raw);
      } catch (err) {
        log(`[Discovery] Ignoring non-JSON reply from ${rinfo.address}: ${raw.slice(0, 200)}`);
        return;
      }
      log(`[Discovery] Reply from ${rinfo.address} after ${Date.now() - started}ms: ${raw.slice(0, 1000)}`);
      if (text(json.Device) !== 'HEALTHBOX3') {
        log(`[Discovery] ${rinfo.address} is a "${json.Device}", not a Healthbox 3.0, ignored`);
        return;
      }
      const id = text(json.warranty_number);
      if (!id) {
        log(`[Discovery] Healthbox at ${rinfo.address} sent no warranty number, ignored`);
        return;
      }
      if (found.has(id)) return;
      found.set(id, {
        id,
        ip: text(json.IP) || rinfo.address,
        name: text(json.Description) || 'Healthbox 3.0',
        firmware: text(json.Firmwareversion),
        serial: text(json.serial),
        mac: text(json.MAC),
        raw: json,
      });
    });

    socket.bind(() => {
      try {
        socket.setBroadcast(true);
        const message = Buffer.from(DISCOVERY_MESSAGE);
        socket.send(message, 0, message.length, DISCOVERY_PORT, '255.255.255.255', (err) => {
          if (err) log('[Discovery] Broadcast failed:', err.code || '', err.message);
          else log(`[Discovery] Broadcast sent, listening ${duration}ms`);
        });
      } catch (err) {
        log('[Discovery] Broadcast failed:', err.code || '', err.message);
      }
    });

    setTimeout(() => finish('timeout'), duration);
  });
}

module.exports = { discoverHealthboxes };
