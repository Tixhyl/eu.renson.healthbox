'use strict';

const dgram = require('dgram');
const { HealthboxApi } = require('./api');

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

/** IPv4 addresses on a private (or loopback) network; only those are ever scanned. */
function scannableBase(address) {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(:\d{1,5})?$/.exec(String(address || '').trim());
  if (!match) return null;
  const [a, b, c, d] = match.slice(1, 5).map(Number);
  if ([a, b, c, d].some((n) => n > 255)) return null;
  const isPrivate = a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  if (!isPrivate) return null;
  return {
    prefix: `${a}.${b}.${c}.`, host: d, port: match[5] || '',
  };
}

/**
 * Fallback when the UDP broadcast gets no answer (broadcasts filtered, Homey app running in Docker, ...):
 * asks every address of the /24 around the last known IP for /v2/api/data/current and returns the
 * first one that match(current) accepts, as { ip, current }, or null. Only private networks are scanned.
 */
async function scanSubnet({
  around, match, log = () => {}, concurrency = 32, timeout = 1500,
}) {
  const base = scannableBase(around);
  if (!base) {
    log(`[Scan] ${around || '<none>'} is not a private IPv4 address, not scanning`);
    return null;
  }
  // Nearest addresses first: a DHCP server usually hands out a nearby address.
  const hosts = [];
  for (let distance = 1; distance < 254; distance++) {
    [base.host + distance, base.host - distance].forEach((host) => {
      if (host >= 1 && host <= 254 && !hosts.includes(host)) hosts.push(host);
    });
  }
  const started = Date.now();
  log(`[Scan] Asking ${hosts.length} addresses ${base.prefix}1-254${base.port} for the Healthbox`);
  let found = null;
  let answered = 0;
  let next = 0;
  const worker = async () => {
    while (!found && next < hosts.length) {
      const ip = `${base.prefix}${hosts[next++]}${base.port}`;
      try {
        const current = await new HealthboxApi(ip, { timeout }).getCurrent();
        answered++;
        if (!found && match(current)) found = { ip, current };
        else log(`[Scan] ${ip} answers /data/current but is not this Healthbox`);
      } catch (err) { /* nothing there, or not a Healthbox */ }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  log(`[Scan] ${found ? `Found at ${found.ip}` : 'Not found'} after ${Date.now() - started}ms (${answered} Healthbox-like answer(s))`);
  return found;
}

module.exports = { discoverHealthboxes, scanSubnet, scannableBase };
