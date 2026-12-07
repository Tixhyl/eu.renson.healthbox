'use strict';

const {
  HealthboxApi, maskKey, warrantyNumberOf, roomsOf,
} = require('./api');

// Settings every device of one Healthbox shares (Homey has one settings schema per driver).
const SHARED_SETTINGS = ['ip', 'api_key', 'auto_ip', 'poll_interval'];
const DEFAULT_POLL_SECONDS = 10; // same as v1.5.x
const FAILURES_BEFORE_UNAVAILABLE = 3; // same as v1.5.x
// Searches after a failure: 2 min, 5 min, then every 10 min (a rebooting Healthbox needs a few minutes).
const REDISCOVERY_BACKOFF_MS = [2 * 60 * 1000, 5 * 60 * 1000, 10 * 60 * 1000];
const KEY_RECHECK_MS = 30 * 60 * 1000;
const STATS_INTERVAL_MS = 60 * 60 * 1000;
const SLOW_VALUES_MS = 5 * 60 * 1000;

function sameValue(a, b) {
  return (a === undefined || a === null ? '' : a) === (b === undefined || b === null ? '' : b);
}

/**
 * One Healthbox on the network and every Homey device that belongs to it
 * (the ventilation unit "#box" and its rooms). Polls the Healthbox once for all of them,
 * keeps their shared settings in step and follows the Healthbox when its IP changes.
 */
class HealthboxConnection {

  constructor(driver, id) {
    this.driver = driver;
    this.homey = driver.homey;
    this.id = id;
    this.devices = new Set();
    this.ip = '';
    this.apiKey = '';
    this.autoIp = true;
    this.pollInterval = DEFAULT_POLL_SECONDS;
    this.api = null;
    this.failures = 0;
    this.keyState = 'unknown';
    this.keyCheckedAt = 0;
    this.lastRediscovery = 0;
    this.rediscoveryAttempts = 0;
    this.lastCurrent = null;
    this.lastRoomSummary = '';
    this.lastSuccessAt = null;
    this.lastError = null;
    this.polling = false;
    this.stopped = false;
    this.stats = { polls: 0, failures: 0, commands: 0 };
    this.statsTimer = this.homey.setInterval(() => this.logStats(), STATS_INTERVAL_MS);
  }

  log(...args) {
    this.driver.log(`[Healthbox ${this.id}]`, ...args);
  }

  error(...args) {
    this.driver.error(`[Healthbox ${this.id}]`, ...args);
  }

  get boxDevice() {
    return [...this.devices].find((device) => device.isBox());
  }

  get roomDevices() {
    return [...this.devices].filter((device) => !device.isBox());
  }

  sharedSettings() {
    return {
      ip: this.ip, api_key: this.apiKey, auto_ip: this.autoIp, poll_interval: this.pollInterval,
    };
  }

  // ---- devices ----------------------------------------------------------------

  register(device) {
    this.devices.add(device);
    if (this.stopped) this.statsTimer = this.homey.setInterval(() => this.logStats(), STATS_INTERVAL_MS);
    this.stopped = false;
    this.scheduleStart();
  }

  unregister(device) {
    this.devices.delete(device);
    if (this.devices.size === 0) {
      this.log('Last device removed, stopping');
      this.stop();
      this.driver.removeConnection(this.id);
    }
  }

  /** Devices register one by one at startup; start once they are all in. */
  scheduleStart() {
    if (this.startTimer) this.homey.clearTimeout(this.startTimer);
    this.startTimer = this.homey.setTimeout(() => {
      this.startTimer = null;
      this.start().catch((err) => this.error('Start failed:', err.message));
    }, 1000);
  }

  async start() {
    const devices = [...this.devices];
    // The ventilation unit's settings win; a Healthbox paired without its unit uses a room's.
    const source = devices.find((device) => device.isBox() && device.getSetting('ip'))
      || devices.find((device) => device.getSetting('ip'));
    if (!source) {
      this.log(`No IP address known for ${devices.length} device(s); waiting for discovery or a settings change`);
      await this.rediscover('no IP address known');
      return;
    }
    this.adopt(source.getSettings(), `"${source.getName()}"`);
    await this.syncSettings();
    this.log(`Started for ${devices.length} device(s): ${devices.map((d) => `"${d.getName()}" (${d.isBox() ? 'unit' : `room ${d.roomId}`})`).join(', ')}`);
    this.restartPolling(0);
    if (!this.infoChecked) {
      this.infoChecked = true;
      this.refreshInfo().catch((err) => this.error('Info refresh failed:', err.message));
    }
  }

  /** One discovery after start: fills in the firmware and catches an IP that changed while Homey was off. */
  async refreshInfo() {
    const found = await this.driver.discover();
    const me = found.find((healthbox) => healthbox.id === this.id);
    if (!me) {
      this.log(`Not seen in the startup discovery (${found.length} Healthbox(es) answered)`);
      return;
    }
    this.log(`Startup discovery: at ${me.ip}, firmware ${me.firmware || '?'}`);
    await this.setInfo(me);
    if (me.ip === this.ip || !this.autoIp) return;
    if (this.ip) {
      // Only replace an address that does not work: a working, hand-entered address stays.
      const works = await new HealthboxApi(this.ip, { timeout: 5000 }).getCurrent().then(() => true, () => false);
      if (works) {
        this.log(`Discovery reports ${me.ip}, but ${this.ip} works, so it is kept`);
        return;
      }
    }
    await this.changeIp(me.ip, 'startup discovery');
  }

  async setInfo(found) {
    await Promise.all([...this.devices].map(async (device) => {
      const update = {};
      if (found.firmware && device.getSetting('firmware') !== found.firmware) update.firmware = found.firmware;
      if (device.getSetting('healthbox_id') !== this.id) update.healthbox_id = this.id;
      if (Object.keys(update).length) await device.setSettings(update).catch(() => {});
    }));
  }

  stop() {
    this.stopped = true;
    if (this.pollTimer) this.homey.clearTimeout(this.pollTimer);
    if (this.startTimer) this.homey.clearTimeout(this.startTimer);
    if (this.statsTimer) this.homey.clearInterval(this.statsTimer);
    this.pollTimer = null;
    this.startTimer = null;
  }

  // ---- settings ---------------------------------------------------------------

  adopt(settings, from) {
    const next = {
      ip: String(settings.ip || '').trim(),
      apiKey: String(settings.api_key || '').trim(),
      autoIp: settings.auto_ip !== false,
      pollInterval: Math.min(3600, Math.max(5, Number(settings.poll_interval) || DEFAULT_POLL_SECONDS)),
    };
    const changes = [];
    if (next.ip !== this.ip) changes.push(`ip ${this.ip || '<none>'} -> ${next.ip || '<none>'}`);
    if (next.apiKey !== this.apiKey) changes.push(`api key ${maskKey(this.apiKey)} -> ${maskKey(next.apiKey)}`);
    if (next.autoIp !== this.autoIp) changes.push(`auto ip ${next.autoIp}`);
    if (next.pollInterval !== this.pollInterval) changes.push(`interval ${next.pollInterval}s`);
    if (next.apiKey !== this.apiKey || next.ip !== this.ip) {
      this.keyState = 'unknown';
      this.keyCheckedAt = 0;
    }
    // A key changed while running (settings, pairing) is sent once; the key loaded at app start is not.
    if (this.adopted && next.apiKey && next.apiKey !== this.apiKey) this.keyNeedsUpload = true;
    this.adopted = true;
    this.ip = next.ip;
    this.apiKey = next.apiKey;
    this.autoIp = next.autoIp;
    this.pollInterval = next.pollInterval;
    this.api = this.ip ? new HealthboxApi(this.ip, { log: (...args) => this.log(...args) }) : null;
    if (changes.length) this.log(`Settings from ${from}: ${changes.join(', ')}`);
  }

  /** Copies the shared settings to every device (except the one being edited) that differs. */
  async syncSettings(except) {
    const wanted = this.sharedSettings();
    await Promise.all([...this.devices].filter((device) => device !== except).map(async (device) => {
      const current = device.getSettings();
      const diff = {};
      SHARED_SETTINGS.forEach((key) => {
        if (!sameValue(current[key], wanted[key])) diff[key] = wanted[key];
      });
      if (Object.keys(diff).length === 0) return;
      this.log(`Copying ${Object.keys(diff).join(', ')} to "${device.getName()}"`);
      await device.setSettings(diff).catch((err) => this.error(`Could not update settings of "${device.getName()}":`, err.message));
    }));
  }

  /** Called from a device's onSettings with the settings it is about to save. */
  async applyFromDevice(device, newSettings) {
    this.adopt(newSettings, `settings of "${device.getName()}"`);
    await this.syncSettings(device);
    this.failures = 0;
    this.restartPolling(0);
  }

  /** Used by pairing when the Healthbox is paired again (new IP or new API key). */
  async update(values, reason) {
    const settings = this.sharedSettings();
    Object.keys(values).forEach((key) => {
      if (values[key] !== undefined) settings[key] = values[key];
    });
    this.adopt(settings, reason);
    await this.syncSettings();
    this.failures = 0;
    this.restartPolling(0);
  }

  async changeIp(ip, reason) {
    if (!ip || ip === this.ip) return;
    this.log(`IP address changed from ${this.ip || '<none>'} to ${ip} (${reason})`);
    await this.update({ ip }, reason);
  }

  // ---- polling ----------------------------------------------------------------

  restartPolling(delayMs = this.pollInterval * 1000) {
    if (this.stopped) return;
    if (this.pollTimer) this.homey.clearTimeout(this.pollTimer);
    this.pollTimer = this.homey.setTimeout(() => this.pollLoop(), delayMs);
  }

  refreshSoon() {
    this.restartPolling(2000);
  }

  async pollLoop() {
    this.pollTimer = null;
    if (this.stopped) return;
    if (this.polling) {
      this.restartPolling(1000);
      return;
    }
    try {
      await this.poll();
    } catch (err) {
      this.error('Unexpected error while polling:', err);
    }
    if (!this.pollTimer) this.restartPolling();
  }

  async poll() {
    if (!this.api) return;
    this.polling = true;
    this.stats.polls++;
    try {
      await this.checkKeyIfDue();
      const current = await this.api.getCurrent();
      const reportedId = warrantyNumberOf(current);
      if (reportedId && reportedId !== this.id) {
        const err = new Error(`${this.ip} answers as Healthbox ${reportedId}, not as this one`);
        err.code = 'WRONG_HEALTHBOX';
        throw err;
      }
      this.lastCurrent = current;
      this.lastSuccessAt = new Date();
      this.lastError = null;
      this.logRoomsIfChanged(current);

      const rooms = this.roomDevices;
      const box = this.boxDevice;
      const [fan, ...boosts] = await Promise.all([
        box ? this.api.getFan().catch((err) => this.partialFailure('fan', err)) : null,
        ...rooms.map((device) => (current.room && current.room[device.roomId]
          ? this.api.getBoost(device.roomId).catch((err) => this.partialFailure(`boost of room ${device.roomId}`, err))
          : null)),
      ]);

      if (this.failures > 0) this.log(`Healthbox answers again at ${this.ip} after ${this.failures} failed poll(s)`);
      this.failures = 0;
      this.rediscoveryAttempts = 0;

      await Promise.all(rooms.map((device, index) => device
        .updateRoom(current.room ? current.room[device.roomId] : undefined, boosts[index])
        .catch((err) => this.error(`Updating "${device.getName()}" failed:`, err.message))));
      if (box) {
        if (fan && !this.fanLogged) {
          this.fanLogged = true;
          this.log(`Fan values: ${JSON.stringify(fan).slice(0, 500)}`);
        }
        const anyBoost = rooms.length ? boosts.some((boost) => boost && boost.enable === true) : null;
        await box.updateBox(current, fan, anyBoost)
          .catch((err) => this.error(`Updating "${box.getName()}" failed:`, err.message));
        await this.readSlowValues(box);
      }
    } catch (err) {
      await this.handleFailure(err);
    } finally {
      this.polling = false;
    }
  }

  /** Values that rarely change: the error list every ~5 minutes, the firmware once. Never fails the poll. */
  async readSlowValues(box) {
    if (Date.now() - (this.slowReadAt || 0) < SLOW_VALUES_MS) return;
    this.slowReadAt = Date.now();
    try {
      const errors = await this.api.getErrors();
      let list = null;
      if (Array.isArray(errors)) list = errors;
      else if (errors && Array.isArray(errors.errors)) list = errors.errors;
      const count = list ? list.length : null;
      if (count !== this.lastErrorCount) {
        this.log(`Healthbox reports ${count === null ? 'an unknown error format' : `${count} error(s)`}: ${JSON.stringify(errors).slice(0, 500)}`);
        this.lastErrorCount = count;
      }
      if (count !== null) await box.updateErrors(count);
    } catch (err) {
      this.partialFailure('errors', err);
    }
    if (!this.firmwareRead) {
      this.firmwareRead = true;
      try {
        const global = await this.api.getCoreGlobal();
        const key = global && typeof global === 'object' ? Object.keys(global).find((k) => /firmware/i.test(k)) : undefined;
        const value = key && global[key];
        const firmware = value && typeof value === 'object' ? value.value : value;
        this.log(`Unit information fields: ${global && typeof global === 'object' ? Object.keys(global).join(', ') : typeof global}; firmware ${firmware || '?'}`);
        if (firmware && typeof firmware !== 'object') await this.setInfo({ firmware: String(firmware) });
      } catch (err) {
        this.partialFailure('unit information', err);
      }
    }
  }

  partialFailure(what, err) {
    const key = `${what}:${err.statusCode || err.code}`;
    if (this.lastPartialFailure !== key) this.log(`Could not read ${what}: ${err.message}`);
    this.lastPartialFailure = key;
    return null;
  }

  logRoomsIfChanged(current) {
    const summary = roomsOf(current).map((room) => {
      const sensors = Array.isArray(room.data.sensor) ? room.data.sensor.map((s) => s && s.type).filter(Boolean) : [];
      return `${room.id}="${room.name}"${sensors.length ? ` [${sensors.join(', ')}]` : ''}`;
    }).join('; ');
    if (summary === this.lastRoomSummary) return;
    this.lastRoomSummary = summary;
    this.log(`Rooms reported: ${summary || 'none'}`);
  }

  async handleFailure(err) {
    this.failures++;
    this.stats.failures++;
    this.lastError = err.message;
    const loud = this.failures === 1 || this.failures === FAILURES_BEFORE_UNAVAILABLE || this.failures % 30 === 0;
    if (loud) this.log(`Poll ${this.failures} in a row failed: ${err.message}`);
    if (this.failures === FAILURES_BEFORE_UNAVAILABLE) {
      this.log(`Marking ${this.devices.size} device(s) unavailable`);
      const message = this.homey.__('healthbox.errors.unreachable').replace('__ip__', this.ip);
      await Promise.all([...this.devices].map((device) => device.setUnavailable(message).catch(() => {})));
    }
    if (this.failures >= FAILURES_BEFORE_UNAVAILABLE || err.code === 'WRONG_HEALTHBOX') {
      await this.rediscover(`${this.failures} failed poll(s)`);
    }
  }

  /** Looks the Healthbox up by its warranty number and follows it to its new IP. */
  async rediscover(reason) {
    if (!this.autoIp) {
      if (!this.autoIpOffLogged) this.log('Not looking for a new IP: "find the IP automatically" is off');
      this.autoIpOffLogged = true;
      return;
    }
    this.autoIpOffLogged = false;
    const wait = this.rediscoveryAttempts === 0 ? 0
      : REDISCOVERY_BACKOFF_MS[Math.min(this.rediscoveryAttempts, REDISCOVERY_BACKOFF_MS.length) - 1];
    if (this.rediscovering || Date.now() - this.lastRediscovery < wait) return;
    this.rediscovering = true;
    this.lastRediscovery = Date.now();
    this.rediscoveryAttempts++;
    try {
      this.log(`Searching the network for this Healthbox (${reason})`);
      const found = await this.driver.discover();
      const me = found.find((healthbox) => healthbox.id === this.id);
      if (!me) {
        const next = REDISCOVERY_BACKOFF_MS[Math.min(this.rediscoveryAttempts, REDISCOVERY_BACKOFF_MS.length) - 1];
        this.log(`Not found by discovery (${found.length} other Healthbox(es) answered); next search in ${next / 60000} min`);
      } else if (me.ip === this.ip) {
        this.log(`Discovery finds it at the same IP ${this.ip}, so the IP did not change`);
        await this.setInfo(me);
      } else {
        await this.setInfo(me);
        await this.changeIp(me.ip, 'found by discovery');
      }
    } catch (err) {
      this.error('Discovery failed:', err.message);
    } finally {
      this.rediscovering = false;
    }
  }

  // ---- API key (unlocks the room sensors) -------------------------------------

  async checkKeyIfDue() {
    if (Date.now() - this.keyCheckedAt < KEY_RECHECK_MS) return;
    this.keyCheckedAt = Date.now();
    let state = 'none';
    if (this.apiKey) {
      try {
        state = await this.api.ensureKey(this.apiKey, { force: this.keyNeedsUpload });
        this.keyNeedsUpload = false;
      } catch (err) {
        // Try again in a minute; the poll that follows reports the connection problem.
        this.keyCheckedAt = Date.now() - KEY_RECHECK_MS + 60 * 1000;
        return;
      }
    }
    if (state !== this.keyState) {
      if (state === 'none') this.log('No API key set: the room sensors (temperature, humidity, CO2, VOC) are not available');
      else this.log(`API key ${maskKey(this.apiKey)} is ${state}`);
    }
    this.keyState = state;
    const warning = state === 'invalid' ? this.homey.__('healthbox.errors.key_invalid') : null;
    await Promise.all([...this.devices].map(async (device) => {
      if (typeof device.setWarning !== 'function') return;
      if (warning) await device.setWarning(warning).catch(() => {});
      else await device.unsetWarning().catch(() => {});
    }));
  }

  // ---- commands ---------------------------------------------------------------

  /** Rooms the ventilation unit boosts: its paired rooms, or every room when none is paired. */
  boostTargets() {
    const paired = this.roomDevices.map((device) => device.roomId);
    if (paired.length) return paired;
    return roomsOf(this.lastCurrent).map((room) => room.id);
  }

  async boostRooms(roomIds, payload, source) {
    if (!this.api) throw new Error(this.homey.__('healthbox.errors.no_ip'));
    this.stats.commands++;
    this.log(`Boost ${JSON.stringify(payload)} for room(s) ${roomIds.join(', ') || 'none'} (${source})`);
    const failed = [];
    await Promise.all(roomIds.map(async (roomId) => {
      try {
        await this.api.setBoost(roomId, payload);
      } catch (err) {
        if (err.statusCode) {
          failed.push(`room ${roomId}: ${err.message}`);
          return;
        }
        // Network hiccup: one retry, as v1.5.x did.
        await new Promise((resolve) => setTimeout(resolve, 2000));
        await this.api.setBoost(roomId, payload).catch((retryErr) => failed.push(`room ${roomId}: ${retryErr.message}`));
      }
    }));
    this.refreshSoon();
    if (failed.length) {
      this.error(`Boost failed for ${failed.join('; ')}`);
      throw new Error(this.homey.__('healthbox.errors.command_failed').replace('__ip__', this.ip));
    }
  }

  logStats() {
    this.log(`Last hour: ${this.stats.polls} polls, ${this.stats.failures} failed, ${this.stats.commands} command(s); ip ${this.ip}, key ${this.keyState}, ${this.devices.size} device(s)`);
    this.stats = { polls: 0, failures: 0, commands: 0 };
  }

}

module.exports = { HealthboxConnection, SHARED_SETTINGS, REDISCOVERY_BACKOFF_MS };
