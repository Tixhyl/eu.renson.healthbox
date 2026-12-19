'use strict';

const { Device } = require('homey');
const { FluxApi, maskKey } = require('./api');
const { discoverFluxDevices } = require('./discovery');

const DEFAULT_POLL_SECONDS = 60;
const MIN_POLL_SECONDS = 15;
const REFRESH_AFTER_COMMAND_MS = 3000;
const MAX_FAILURES_BEFORE_UNAVAILABLE = 3;
// The Flux runs a manual command for at most 120 minutes; longer runs are re-sent.
const MAX_UNIT_MINUTES = 120;
const MINUTE = 60 * 1000;
// The API refuses a speed above 100%. Only the Renson app can ask for more (up to 120%).
const MAX_API_PERCENT = 100;
// Store key of the running timed command (boost, minimum, maximum or sleep).
// Named "sleep" because up to v1.7.0 only sleep mode used it.
const RUN_STORE_KEY = 'sleep';
const STATS_INTERVAL = 60 * MINUTE;
const KNOWN_VENTILATION_FIELDS = ['mode', 'percent', 'preset', 'limits', 'breeze'];
const KNOWN_GLOBAL_FIELDS = ['device_details', 'error', 'filter_warning', 'operational'];
const KNOWN_SENSOR_FIELDS = ['level', 'enable'];

// Paths outside the documented third-party API that the Renson web UI uses on related
// units (Flux Go, same firmware line). Probed once per start, read-only, with the normal
// API key, to learn whether live fan data is available in automatic mode.
const EXPLORE_PATHS = [
  '/api/v1/thirdparty',
  '/api/v1/decision',
  '/api/v1/decision/status',
  '/api/v1/decision/sensor_values',
  '/api/v1/filter/current_lifetime',
];
const KNOWN_MODES = ['automatic', 'manual'];

const BASE_CAPABILITIES = ['flux_mode', 'flux_fan_speed', 'breeze_active', 'flux_filter_warning', 'flux_problem'];
const SENSOR_CAPABILITIES = {
  co2: 'flux_co2_level',
  voc: 'flux_voc_level',
  humidity: 'flux_humidity_level',
};

function titleCase(value) {
  return String(value)
    .replace(/_/g, ' ')
    .toLowerCase()
    .replace(/(^|\s)\S/g, (c) => c.toUpperCase());
}

class RensonFluxDevice extends Device {

  /** Log with the device name, so reports with several Flux units stay readable. */
  dlog(...args) {
    this.log(`[Flux "${this.getName()}"]`, ...args);
  }

  derror(...args) {
    this.error(`[Flux "${this.getName()}"]`, ...args);
  }

  async onInit() {
    this.failures = 0;
    this.unavailableSince = null;
    this.stats = {
      ok: 0, failed: 0, since: Date.now(), lastError: null,
    };
    this.lastRaw = {};
    this.pollTimer = null;
    this.run = null;
    this.runTimer = null;
    this.refreshTimer = null;
    this.rediscovering = false;
    this.last = {};

    this.dlog(`Initializing: id=${this.getData().id}, ip=${this.getSetting('ip')}, key=${maskKey(this.getSetting('api_key'))}, `
      + `poll=${this.getPollInterval() / 1000}s, store=${JSON.stringify(this.getStore())}`);

    for (const capability of BASE_CAPABILITIES) {
      if (!this.hasCapability(capability)) {
        this.dlog(`Adding missing capability ${capability}`);
        await this.addCapability(capability).catch((err) => this.derror(`addCapability ${capability} failed:`, err.message));
      }
    }
    this.dlog(`Capabilities: ${this.getCapabilities().join(', ')}`);

    this.createApi();
    this.resumeRun();
    await this.poll();
    this.schedulePolling();

    this.dlog('Initialized');
    this.fillInfoFromDiscovery().catch((err) => this.derror('Reading unit info failed:', err.message));
    this.homey.setTimeout(() => this.exploreApi().catch((err) => this.derror('API exploration failed:', err.message)), 10 * 1000);
  }

  async onAdded() {
    this.dlog('Device added by the user');
  }

  async onRenamed(name) {
    this.dlog(`Renamed to "${name}"`);
  }

  createApi() {
    this.api = new FluxApi(this.getSetting('ip'), this.getSetting('api_key'), { log: (...args) => this.dlog(...args) });
    this.dlog(`API client: ${this.api.describe()}`);
  }

  setCap(capability, value) {
    if (!this.hasCapability(capability)) return Promise.resolve();
    return this.setCapabilityValue(capability, value)
      .catch((err) => this.derror(`setCapabilityValue(${capability}, ${JSON.stringify(value)}) failed:`, err.message));
  }

  fireTrigger(id, tokens) {
    this.dlog(`Trigger "${id}"${tokens ? ` tokens=${JSON.stringify(tokens)}` : ''}`);
    return this.homey.flow.getDeviceTriggerCard(id)
      .trigger(this, tokens)
      .catch((err) => this.derror(`Trigger "${id}" failed:`, err.message));
  }

  /** Logs a raw API answer the first time and whenever it changes. */
  logRawIfChanged(endpoint, data) {
    const json = JSON.stringify(data);
    if (this.lastRaw[endpoint] !== json) {
      this.dlog(`${this.lastRaw[endpoint] === undefined ? 'Raw' : 'Changed'} ${endpoint}: ${json}`);
      this.lastRaw[endpoint] = json;
    }
  }

  getPollInterval() {
    const seconds = Number(this.getSetting('poll_interval')) || DEFAULT_POLL_SECONDS;
    return Math.max(MIN_POLL_SECONDS, seconds) * 1000;
  }

  schedulePolling() {
    if (this.pollTimer) this.homey.clearInterval(this.pollTimer);
    this.pollTimer = this.homey.setInterval(() => this.poll(), this.getPollInterval());
    this.dlog(`Polling every ${this.getPollInterval() / 1000}s`);
  }

  /** Called after repair. */
  async reconnect() {
    this.dlog('Reconnecting with new settings');
    this.lastRaw = {};
    this.createApi();
    this.failures = 0;
    await this.poll();
  }

  // ---------------------------------------------------------------------------
  // Polling
  // ---------------------------------------------------------------------------

  async poll() {
    if (this.polling) return;
    this.polling = true;
    const startedAt = Date.now();
    // While a unit stays offline, only log every 10th failed poll in full.
    this.api.quiet = !this.isLoudFailure(this.failures + 1);
    try {
      const [ventilation, sensors, global] = await Promise.all([
        this.api.getVentilation(),
        this.api.getSensors().catch((err) => {
          // Sensors are optional; don't mark the device unavailable for this alone.
          if (this.lastRaw.sensorsError !== err.message) {
            this.dlog(`Could not read /sensors (not fatal, logged once until it changes): ${err.message}`);
            this.lastRaw.sensorsError = err.message;
          }
          return null;
        }),
        this.api.getGlobal().catch((err) => {
          if (this.lastRaw.globalError !== err.message) {
            this.dlog(`Could not read /global (not fatal, logged once until it changes): ${err.message}`);
            this.lastRaw.globalError = err.message;
          }
          return null;
        }),
      ]);

      this.logRawIfChanged('/ventilation', ventilation);
      if (sensors) this.logRawIfChanged('/sensors', sensors);
      if (global) this.logRawIfChanged('/global', global);

      await this.updateVentilation(ventilation);
      await this.followRun(ventilation, startedAt);
      if (sensors) await this.updateSensors(sensors);
      if (global) await this.updateGlobal(global);

      if (this.failures > 0) this.dlog(`Connection OK again after ${this.failures} failed poll(s)`);
      this.failures = 0;
      this.stats.ok++;
      if (!this.getAvailable()) {
        const downFor = this.unavailableSince ? Math.round((Date.now() - this.unavailableSince) / 1000) : '?';
        this.dlog(`Marking available again (was unavailable for ${downFor}s)`);
        this.unavailableSince = null;
        await this.setAvailable();
      }
    } catch (err) {
      this.failures++;
      this.stats.failed++;
      this.stats.lastError = err.message;
      if (this.isLoudFailure(this.failures)) {
        this.derror(`Poll failed (${this.failures} in a row${this.failures > MAX_FAILURES_BEFORE_UNAVAILABLE ? ', only every 10th is logged while offline' : ''}): ${err.message}`
        + `${err.statusCode ? ` [HTTP ${err.statusCode}]` : ''}${err.code ? ` [${err.code}]` : ''}`);
      }
      if (this.failures >= MAX_FAILURES_BEFORE_UNAVAILABLE) {
        const badKey = err.statusCode === 401 || err.statusCode === 403;
        const message = badKey ? this.homey.__('flux.errors.invalid_key') : this.homey.__('flux.errors.unreachable');
        if (this.getAvailable()) {
          this.dlog(`Marking unavailable after ${this.failures} failed polls (${badKey ? 'API key rejected' : 'unreachable'})`);
          this.unavailableSince = Date.now();
        }
        await this.setUnavailable(message).catch((e) => this.derror('setUnavailable failed:', e.message));
        if (!badKey) this.rediscover();
      }
    } finally {
      this.polling = false;
      this.logStats();
    }
  }

  isLoudFailure(n) {
    return n <= MAX_FAILURES_BEFORE_UNAVAILABLE || n % 10 === 0;
  }

  /** Hourly summary, so a report shows how stable the connection was. */
  logStats() {
    if (Date.now() - this.stats.since < STATS_INTERVAL) return;
    this.dlog(`Stats last ${Math.round((Date.now() - this.stats.since) / MINUTE)} min: ${this.stats.ok} polls OK, `
      + `${this.stats.failed} failed${this.stats.lastError ? ` (last error: ${this.stats.lastError})` : ''}`);
    this.stats = {
      ok: 0, failed: 0, since: Date.now(), lastError: null,
    };
  }

  async updateVentilation(data) {
    const mode = data.mode ? String(data.mode).toLowerCase() : null;
    // Only reported in manual mode; in automatic mode the third-party API gives no speed.
    const percent = typeof data.percent === 'number' ? Math.round(data.percent) : null;
    const preset = data.preset ? String(data.preset).toLowerCase() : null;
    // Breeze is only reported in automatic mode. When it is missing, keep the last known
    // state instead of switching it off (which fired breeze on/off triggers on every mode change).
    const breezeReported = Boolean(data.breeze && typeof data.breeze === 'object');
    const breeze = breezeReported ? Boolean(data.breeze.enable) : this.last.breeze;

    // Shape checks: anything unexpected is logged once, so the driver can be adjusted.
    const unknownFields = Object.keys(data).filter((k) => !KNOWN_VENTILATION_FIELDS.includes(k));
    this.warnOnce('ventFields', unknownFields.length ? `/ventilation has fields the driver does not use yet: ${unknownFields.join(', ')}` : null);
    let modeWarning = null;
    if (!mode) modeWarning = '/ventilation has no "mode" field';
    else if (!KNOWN_MODES.includes(mode)) modeWarning = `Unknown mode "${data.mode}" (shown as-is)`;
    this.warnOnce('mode', modeWarning);
    this.warnOnce('percent', (data.percent !== undefined && data.percent !== null && typeof data.percent !== 'number')
      ? `"percent" is not a number: ${JSON.stringify(data.percent)}` : null);
    if (!breezeReported && !this.loggedBreezeMissing) {
      this.loggedBreezeMissing = true;
      this.dlog(`/ventilation has no "breeze" field in mode "${mode}", keeping the last known breeze state`);
    }
    if (mode === 'automatic' && percent === null && !this.loggedNoAutoPercent) {
      this.loggedNoAutoPercent = true;
      this.dlog('Automatic mode: the third-party API reports no fan percentage, so fan speed stays empty');
    }

    let modeText = this.homey.__('flux.mode.unknown');
    if (mode === 'automatic') modeText = this.homey.__('flux.mode.automatic');
    else if (mode === 'manual') {
      let detail = null;
      if (preset && preset !== 'unknown') detail = this.translate(`flux.preset.${preset}`, preset);
      else if (percent !== null) detail = `${percent}%`;
      modeText = detail ? `${this.homey.__('flux.mode.manual')} (${detail})` : this.homey.__('flux.mode.manual');
    } else if (mode) modeText = titleCase(mode);

    this.mode = mode;
    await this.setCap('flux_mode', modeText);
    await this.setCap('flux_fan_speed', percent);
    if (breeze !== undefined) await this.setCap('breeze_active', breeze);

    // Triggers (only on real changes, not on the first poll after start)
    if (this.last.modeText !== undefined && this.last.modeText !== modeText) {
      this.dlog(`Mode changed: "${this.last.modeText}" -> "${modeText}"`);
      this.fireTrigger('flux_mode_changed', { mode: modeText, speed: percent !== null ? percent : 0 });
    }
    if (this.last.percent !== undefined && percent !== null && this.last.percent !== percent) {
      this.fireTrigger('flux_fan_speed_changed', { speed: percent });
    }
    if (breezeReported && this.last.breeze !== undefined && this.last.breeze !== breeze) {
      this.fireTrigger(breeze ? 'flux_breeze_activated' : 'flux_breeze_deactivated');
    }
    this.last.modeText = modeText;
    this.last.percent = percent;
    this.last.breeze = breeze;

    // Ventilation limits are shown (read-only) in the device settings.
    const limits = data.limits || {};
    this.limits = limits;
    const lower = limits.lower_percent !== undefined ? `${limits.lower_percent}%` : '-';
    const upper = limits.upper_percent !== undefined ? `${limits.upper_percent}%` : '-';
    if (this.getSetting('lower_limit') !== lower || this.getSetting('upper_limit') !== upper) {
      this.dlog(`Ventilation limits: lower ${lower}, upper ${upper}`);
      await this.setSettings({ lower_limit: lower, upper_limit: upper })
        .catch((err) => this.derror('Saving limits in settings failed:', err.message));
    }
  }

  async updateSensors(data) {
    const unknownSensors = Object.keys(data).filter((k) => !SENSOR_CAPABILITIES[k]);
    this.warnOnce('sensorKeys', unknownSensors.length ? `/sensors has sensors the driver does not use yet: ${unknownSensors.join(', ')}` : null);

    for (const [key, capability] of Object.entries(SENSOR_CAPABILITIES)) {
      const sensor = data[key];
      const raw = sensor && sensor.level;
      if (sensor && typeof sensor === 'object') {
        const extra = Object.keys(sensor).filter((k) => !KNOWN_SENSOR_FIELDS.includes(k));
        this.warnOnce(`sensorFields_${key}`, extra.length ? `Sensor "${key}" has extra fields (e.g. a numeric value?): ${JSON.stringify(sensor)}` : null);
      }
      if (sensor && sensor.enable === false) {
        this.warnOnce(`sensorMissing_${key}`, `Sensor "${key}" is disabled/not installed: ${JSON.stringify(sensor)}`);
        continue;
      }
      if (!raw) {
        // Sensor not installed: no tile for it
        this.warnOnce(`sensorMissing_${key}`, `Sensor "${key}" not reported (not installed?): ${JSON.stringify(sensor)}`);
        continue;
      }

      if (!this.hasCapability(capability)) {
        this.dlog(`Sensor "${key}" detected, adding capability ${capability}`);
        await this.addCapability(capability).catch((err) => this.derror(`addCapability ${capability} failed:`, err.message));
      }

      const levelKey = `flux.level.${String(raw).toLowerCase()}`;
      const translated = this.homey.__(levelKey);
      const hasText = Boolean(translated) && translated !== levelKey;
      const level = hasText ? translated : titleCase(raw);
      if (!hasText) this.warnOnce(`levelText_${key}_${raw}`, `No translation for sensor level "${raw}", shown as "${level}"`);
      await this.setCap(capability, level);

      const lastKey = `sensor_${key}`;
      if (this.last[lastKey] !== undefined && this.last[lastKey] !== level) {
        this.dlog(`Sensor "${key}" level changed: ${this.last[lastKey]} -> ${level}`);
        this.fireTrigger(`flux_${key}_level_changed`, { level });
      }
      this.last[lastKey] = level;
    }
  }

  /** Translated text for a locale key, or the raw value in title case if there is none. */
  translate(key, fallback) {
    const text = this.homey.__(key);
    return (text && text !== key) ? text : titleCase(fallback);
  }

  async updateGlobal(data) {
    const unknownFields = Object.keys(data).filter((k) => !KNOWN_GLOBAL_FIELDS.includes(k));
    this.warnOnce('globalFields', unknownFields.length ? `/global has fields the driver does not use yet: ${unknownFields.join(', ')}` : null);

    if (typeof data.filter_warning === 'boolean') {
      const filter = data.filter_warning;
      await this.setCap('flux_filter_warning', filter);
      if (this.last.filter !== undefined && this.last.filter !== filter) {
        this.dlog(`Filter warning ${filter ? 'ON' : 'off'}`);
        if (filter) this.fireTrigger('flux_filter_warning_on');
      }
      this.last.filter = filter;
    }

    if (typeof data.error === 'boolean' || typeof data.operational === 'boolean') {
      const problem = data.error === true || data.operational === false;
      await this.setCap('flux_problem', problem);
      if (this.last.problem !== undefined && this.last.problem !== problem) {
        this.dlog(`Unit problem state ${problem ? 'ON' : 'off'} (error=${data.error}, operational=${data.operational})`);
        if (problem) this.fireTrigger('flux_problem_on');
      }
      this.last.problem = problem;
    }

    // Keep the identity labels in the settings up to date.
    const details = data.device_details || {};
    const updates = {};
    if (details.serial && this.getSetting('serial') !== String(details.serial)) updates.serial = String(details.serial);
    if (details.warranty_number && this.getSetting('warranty_number') !== String(details.warranty_number)) {
      updates.warranty_number = String(details.warranty_number);
    }
    if (Object.keys(updates).length) {
      this.dlog(`Unit info from /global: ${JSON.stringify(updates)}`);
      await this.setSettings(updates).catch((err) => this.derror('Saving unit info failed:', err.message));
    }
  }

  /** Model and firmware only come from the discovery reply; fill them in for devices paired before v1.6.1. */
  async fillInfoFromDiscovery() {
    const id = this.getStoreValue('discovery_id');
    const firmware = this.getSetting('firmware');
    if (!id || (firmware && firmware !== '-')) return;
    this.dlog('Reading model/firmware from the discovery reply');
    const found = await discoverFluxDevices({ duration: 4000, log: (...args) => this.dlog(...args) });
    const match = found.find((d) => d.id === id);
    if (!match) {
      this.dlog(`Unit ${id} did not answer discovery, model/firmware stay unknown`);
      return;
    }
    const updates = {};
    if (match.model) updates.model = match.model;
    if (match.firmware) updates.firmware = match.firmware;
    if (match.serial) updates.serial = match.serial;
    this.dlog(`Unit info from discovery: ${JSON.stringify(updates)}`);
    if (Object.keys(updates).length) await this.setSettings(updates);
  }

  /**
   * Diagnostics: once per start, read a few endpoints outside the third-party API
   * (read-only GETs with the normal API key) and log what they return. This tells
   * us whether live fan data (speed, flow, rpm) is available in automatic mode.
   */
  async exploreApi() {
    const api = new FluxApi(this.getSetting('ip'), this.getSetting('api_key'), {
      log: (...args) => this.dlog('[Explore]', ...args), verbose: true, timeout: 5000,
    });
    this.dlog(`[Explore] Checking ${EXPLORE_PATHS.length} extra endpoints for live fan data (diagnostics only)`);
    const summary = [];
    for (const path of EXPLORE_PATHS) {
      const result = await api.explore(path);
      summary.push(`${path}=${result.status}`);
    }
    this.dlog(`[Explore] Done: ${summary.join(', ')}`);
  }

  /** Logs a message once per key, and again only when the message changes. */
  warnOnce(key, message) {
    this.warned = this.warned || {};
    if (!message) {
      delete this.warned[key];
      return;
    }
    if (this.warned[key] === message) return;
    this.warned[key] = message;
    this.dlog(`Note: ${message}`);
  }

  refreshSoon() {
    if (this.refreshTimer) this.homey.clearTimeout(this.refreshTimer);
    this.refreshTimer = this.homey.setTimeout(() => {
      this.refreshTimer = null;
      this.poll();
    }, REFRESH_AFTER_COMMAND_MS);
  }

  async rediscover() {
    const id = this.getStoreValue('discovery_id');
    if (this.rediscovering) return;
    if (!id) {
      this.warnOnce('rediscover', 'Cannot look for a new IP: no discovery id stored for this unit');
      return;
    }
    if (this.lastRediscover && Date.now() - this.lastRediscover < 10 * MINUTE) return;
    this.lastRediscover = Date.now();
    this.rediscovering = true;
    this.dlog(`Looking for this unit (id ${id}) on the network, maybe its IP changed`);
    try {
      const found = await discoverFluxDevices({ duration: 4000, log: (...args) => this.dlog(...args) });
      const match = found.find((d) => d.id === id);
      if (!match) {
        this.dlog(`Rediscovery: unit ${id} not found (seen: ${found.map((d) => `${d.ip}=${d.id}`).join(', ') || 'none'})`);
      } else if (match.ip === this.getSetting('ip')) {
        this.dlog(`Rediscovery: unit still at ${match.ip}, so the IP did not change`);
      } else {
        this.dlog(`Unit moved from ${this.getSetting('ip')} to ${match.ip}, updating`);
        await this.setSettings({ ip: match.ip });
        this.createApi();
        await this.poll();
      }
    } catch (err) {
      this.derror('Rediscovery failed', err.message);
    } finally {
      this.rediscovering = false;
    }
  }

  // ---------------------------------------------------------------------------
  // Commands (used by the flow cards)
  // ---------------------------------------------------------------------------

  getMode() {
    return this.mode;
  }

  /** Sends a command, logs the outcome and refreshes the state shortly after. */
  async command(label, fn) {
    this.dlog(`Command: ${label} (current mode: ${this.mode || 'unknown'}, speed: ${this.getCapabilityValue('flux_fan_speed')})`);
    try {
      await fn();
    } catch (err) {
      this.derror(`Command ${label} FAILED: ${err.message}${err.statusCode ? ` [HTTP ${err.statusCode}]` : ''}${err.code ? ` [${err.code}]` : ''}`);
      throw err;
    }
    this.dlog(`Command ${label} accepted, refreshing state in ${REFRESH_AFTER_COMMAND_MS / 1000}s`);
    this.refreshSoon();
  }

  async setBoost(speed, timer) {
    await this.startRun({ kind: 'boost', speed: Math.round(speed) }, timer);
  }

  async setMinimum(timer) {
    await this.startRun({ kind: 'minimum', preset: 'minimum' }, timer);
  }

  async setMaximum(timer) {
    await this.startRun({ kind: 'maximum', preset: 'maximum' }, timer);
  }

  async setAuto() {
    const previous = this.detachRun();
    try {
      await this.command('automatic', () => this.api.setAutomatic());
    } catch (err) {
      this.restoreRun(previous);
      throw err;
    }
    if (previous) this.dlog(`Running ${this.describeRun(previous)} cancelled by: automatic`);
    if (!this.run) await this.clearRunStore();
  }

  /**
   * Runs at a fixed speed for longer than the unit's own limit, then returns to automatic.
   * Unlike the other commands it keeps retrying when the unit can't be reached at the start.
   */
  async setSleep(speed, timer) {
    const previous = this.detachRun();
    if (previous) this.dlog(`Running ${this.describeRun(previous)} cancelled by: new sleep`);
    const run = { kind: 'sleep', speed: Math.round(speed), until: Date.now() + Math.round(timer) * MINUTE };
    this.run = run;
    await this.saveRun(run);
    this.dlog(`Started ${this.describeRun(run)}`);
    await this.runStep(run);
  }

  isSleepRunning() {
    return Boolean(this.run && this.run.kind === 'sleep' && this.run.until > Date.now());
  }

  // ---------------------------------------------------------------------------
  // Timed commands: Homey keeps the time, because the unit does not follow the
  // timer it gets (it showed 120 minutes for a boost of 15). The run is stored,
  // so it also ends on time when the app restarts in between.
  // ---------------------------------------------------------------------------

  describeRun(run) {
    return `${run.kind} (${run.preset || `${run.speed}%`} until ${new Date(run.until).toISOString()})`;
  }

  async saveRun(run) {
    await this.setStoreValue(RUN_STORE_KEY, run).catch((err) => this.derror('Saving the timer failed:', err.message));
  }

  async clearRunStore() {
    await this.unsetStoreValue(RUN_STORE_KEY).catch((err) => this.derror('Clearing the timer failed:', err.message));
  }

  /** Stops following the current run, without sending anything. Returns it, so it can be restored. */
  detachRun() {
    const { run } = this;
    if (this.runTimer) this.homey.clearTimeout(this.runTimer);
    this.runTimer = null;
    this.run = null;
    return run;
  }

  /** After a failed command: the unit still does what it did, so keep following the earlier run. */
  restoreRun(previous) {
    if (!previous || this.run) return;
    this.run = previous;
    this.scheduleRun(previous);
  }

  async startRun(run, timer) {
    const minutes = Math.max(1, Math.round(timer));
    const previous = this.detachRun();
    run.until = Date.now() + minutes * MINUTE;
    try {
      await this.command(`${run.kind} ${run.preset || `${run.speed}%`} for ${minutes} min`, () => this.sendRun(run));
    } catch (err) {
      this.restoreRun(previous);
      throw err;
    }
    if (previous) this.dlog(`Running ${this.describeRun(previous)} replaced by: ${run.kind}`);
    this.detachRun();
    this.run = run;
    await this.saveRun(run);
    if (this.run === run) this.scheduleRun(run);
  }

  /** Sends the manual command for the time that is left (the unit takes at most 120 minutes). */
  async sendRun(run) {
    const remaining = Math.max(1, Math.ceil((run.until - Date.now()) / MINUTE));
    const minutes = Math.min(MAX_UNIT_MINUTES, remaining);
    // Flows made with v1.7.1 can ask for more than 100%: that means "as fast as possible".
    const preset = run.preset || (run.speed > MAX_API_PERCENT ? 'maximum' : null);
    if (preset === 'maximum') await this.sendMaximum(minutes);
    else if (preset) await this.api.setPreset(preset, minutes);
    else await this.api.setManual(this.limitSpeed(run.speed), minutes);
    run.sentAt = Date.now();
    // Re-send one minute before the unit would stop by itself, so there is no gap.
    run.nextAt = remaining <= MAX_UNIT_MINUTES ? run.until : run.sentAt + (MAX_UNIT_MINUTES - 1) * MINUTE;
  }

  /** The speed limits the unit reported; it refuses a speed outside them (HTTP 400). */
  getLimits() {
    const { lower_percent: lower, upper_percent: upper } = this.limits || {};
    return {
      lower: typeof lower === 'number' ? lower : 0,
      upper: typeof upper === 'number' ? Math.min(upper, MAX_API_PERCENT) : MAX_API_PERCENT,
    };
  }

  limitSpeed(speed) {
    const { lower, upper } = this.getLimits();
    const limited = Math.min(Math.max(speed, lower), upper);
    if (limited !== speed) this.dlog(`Speed ${speed}% is outside the limits of the unit (${lower}-${upper}%), using ${limited}%`);
    return limited;
  }

  /** Highest speed: the unit's own "maximum", or its upper limit when it doesn't accept that. */
  async sendMaximum(minutes) {
    try {
      await this.api.setPreset('maximum', minutes);
    } catch (err) {
      if (err.statusCode !== 400) throw err;
      const { upper } = this.getLimits();
      this.dlog(`The unit refused preset "maximum", using ${upper}% instead`);
      await this.api.setManual(upper, minutes);
    }
  }

  scheduleRun(run) {
    if (this.runTimer) this.homey.clearTimeout(this.runTimer);
    const delay = Math.max((run.nextAt || 0) - Date.now(), 1000);
    this.dlog(`Timer: next step of ${this.describeRun(run)} at ${new Date(Date.now() + delay).toISOString()}`);
    this.runTimer = this.homey.setTimeout(() => {
      this.runTimer = null;
      this.runStep(run).catch((err) => this.derror('Timer step failed:', err.message));
    }, delay);
  }

  async runStep(run) {
    if (this.run !== run) return;
    if (run.until - Date.now() < 1000) {
      await this.finishRun(run);
      return;
    }
    try {
      await this.sendRun(run);
      this.refreshSoon();
    } catch (err) {
      this.derror(`Sending ${run.kind} failed, retrying in 1 minute: ${err.message}`);
      run.nextAt = Date.now() + MINUTE;
    }
    if (this.run !== run) return;
    await this.saveRun(run);
    if (this.run === run) this.scheduleRun(run);
  }

  /** End of the time: back to automatic, unless somebody changed the ventilation on the unit itself. */
  async finishRun(run) {
    try {
      if (run.kind !== 'sleep') {
        const state = await this.api.getVentilation();
        if (this.run !== run) return;
        if (!this.isOwnState(run, state)) {
          await this.dropRun(run, state);
          return;
        }
      }
      await this.api.setAutomatic();
    } catch (err) {
      if (this.run !== run) return;
      // After its own limit the unit returns to automatic by itself, so stop trying then.
      if (Date.now() < (run.sentAt || run.until) + MAX_UNIT_MINUTES * MINUTE) {
        this.derror(`Could not return to automatic after ${run.kind}, retrying in 1 minute: ${err.message}`);
        run.nextAt = Date.now() + MINUTE;
        this.scheduleRun(run);
        return;
      }
      this.derror(`Could not return to automatic after ${run.kind}, giving up: ${err.message}`);
    }
    if (this.run !== run) return;
    this.dlog(`Finished ${this.describeRun(run)}, back to automatic`);
    this.detachRun();
    await this.clearRunStore();
    this.refreshSoon();
  }

  /** What the unit shows for a manual command: the preset, or else the speed. */
  static stateOf(ventilation) {
    const mode = String(ventilation.mode || '').toLowerCase();
    if (mode !== 'manual') return mode;
    const preset = String(ventilation.preset || 'unknown').toLowerCase();
    return preset !== 'unknown' ? preset : `${ventilation.percent}%`;
  }

  isOwnState(run, ventilation) {
    const state = RensonFluxDevice.stateOf(ventilation);
    if (state === 'automatic') return false;
    return !run.state || run.state === state;
  }

  async dropRun(run, ventilation) {
    this.dlog(`The unit is now at "${RensonFluxDevice.stateOf(ventilation)}" instead of "${run.state || run.kind}", `
      + `so it was changed outside Homey (or its own timer ended): no longer following ${this.describeRun(run)}`);
    this.detachRun();
    await this.clearRunStore();
  }

  /**
   * Every poll: remembers how the unit reports the running command (it may limit the speed), and
   * stops following it once somebody changes the ventilation in the Renson app. Sleep mode always
   * runs to its end, as before.
   */
  async followRun(ventilation, pollStartedAt) {
    const { run } = this;
    // A poll from around the command can still show the state before it.
    if (!run || run.kind === 'sleep' || pollStartedAt < run.sentAt + 2000) return;
    if (!run.state) {
      const state = RensonFluxDevice.stateOf(ventilation);
      if (!state || state === 'automatic') return;
      run.state = state;
      await this.saveRun(run);
    } else if (!this.isOwnState(run, ventilation)) {
      await this.dropRun(run, ventilation);
    }
  }

  /** On app start: continue a run that was active, or finish one that ended in the meantime. */
  resumeRun() {
    const run = this.getStoreValue(RUN_STORE_KEY);
    if (!run || !run.until) return;
    if (!run.kind) run.kind = 'sleep'; // stored by v1.7.0 or older
    this.run = run;
    this.dlog(`Continuing ${this.describeRun(run)} after a restart`);
    this.scheduleRun(run);
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  async onSettings({ oldSettings, newSettings, changedKeys }) {
    const describe = (k, v) => (k === 'api_key' ? maskKey(v) : JSON.stringify(v));
    this.dlog(`Settings changed: ${changedKeys.map((k) => `${k}: ${describe(k, oldSettings[k])} -> ${describe(k, newSettings[k])}`).join(', ')}`);
    if (changedKeys.includes('ip') || changedKeys.includes('api_key')) {
      const api = new FluxApi(newSettings.ip, newSettings.api_key, { log: (...args) => this.dlog(...args), verbose: true });
      try {
        await api.getVentilation();
        this.dlog('New connection settings work');
      } catch (err) {
        this.derror(`New connection settings rejected: ${err.message}`);
        if (err.statusCode === 401 || err.statusCode === 403) {
          throw new Error(this.homey.__('flux.pair.invalid_key'));
        }
        throw new Error(`${this.homey.__('flux.pair.connection_error')}: ${err.message}`);
      }
      this.api = new FluxApi(newSettings.ip, newSettings.api_key, { log: (...args) => this.dlog(...args) });
      this.lastRaw = {};
      this.failures = 0;
      this.homey.setTimeout(() => this.poll(), 500);
    }
    if (changedKeys.includes('poll_interval')) {
      this.homey.setTimeout(() => this.schedulePolling(), 0);
    }
  }

  stopTimers() {
    if (this.pollTimer) this.homey.clearInterval(this.pollTimer);
    if (this.runTimer) this.homey.clearTimeout(this.runTimer);
    if (this.refreshTimer) this.homey.clearTimeout(this.refreshTimer);
    this.pollTimer = null;
    this.runTimer = null;
    this.refreshTimer = null;
  }

  async onUninit() {
    // Keep the stored timer so it continues after a restart.
    this.dlog(`Stopping (app shutdown/restart)${this.run ? `, ${this.run.kind} continues on start` : ''}`);
    this.stopTimers();
  }

  async onDeleted() {
    this.stopTimers();
    this.dlog('Device deleted');
  }

}

module.exports = RensonFluxDevice;
