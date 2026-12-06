'use strict';

const { Device } = require('homey');
const { FluxApi } = require('./api');
const { discoverFluxDevices } = require('./discovery');

const DEFAULT_POLL_SECONDS = 60;
const MIN_POLL_SECONDS = 15;
const REFRESH_AFTER_COMMAND_MS = 3000;
const MAX_FAILURES_BEFORE_UNAVAILABLE = 3;
// The Flux accepts manual timers of at most 120 minutes; sleep mode keeps re-sending.
const SLEEP_CHUNK_MINUTES = 120;
const MINUTE = 60 * 1000;

const BASE_CAPABILITIES = ['flux_mode', 'flux_fan_speed', 'breeze_active'];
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

  async onInit() {
    this.failures = 0;
    this.pollTimer = null;
    this.sleepTimer = null;
    this.refreshTimer = null;
    this.rediscovering = false;
    this.last = {};
    this.loggedRaw = false;

    for (const capability of BASE_CAPABILITIES) {
      if (!this.hasCapability(capability)) await this.addCapability(capability).catch(this.error);
    }

    this.createApi();
    this.resumeSleep();
    await this.poll();
    this.schedulePolling();

    this.log(`Renson Flux device "${this.getName()}" initialized on ${this.getSetting('ip')}`);
  }

  createApi() {
    this.api = new FluxApi(this.getSetting('ip'), this.getSetting('api_key'));
  }

  getPollInterval() {
    const seconds = Number(this.getSetting('poll_interval')) || DEFAULT_POLL_SECONDS;
    return Math.max(MIN_POLL_SECONDS, seconds) * 1000;
  }

  schedulePolling() {
    if (this.pollTimer) this.homey.clearInterval(this.pollTimer);
    this.pollTimer = this.homey.setInterval(() => this.poll(), this.getPollInterval());
  }

  /** Called after repair. */
  async reconnect() {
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
    try {
      const [ventilation, sensors] = await Promise.all([
        this.api.getVentilation(),
        this.api.getSensors().catch((err) => {
          // Sensors are optional; don't mark the device unavailable for this alone.
          this.log('Could not read /sensors:', err.message);
          return null;
        }),
      ]);

      if (!this.loggedRaw) {
        // Logged once per start so testers can share the raw API shape via a diagnostics report.
        this.log('Raw /ventilation:', JSON.stringify(ventilation));
        this.log('Raw /sensors:', JSON.stringify(sensors));
        this.loggedRaw = true;
      }

      await this.updateVentilation(ventilation);
      if (sensors) await this.updateSensors(sensors);

      this.failures = 0;
      if (!this.getAvailable()) await this.setAvailable();
    } catch (err) {
      this.failures++;
      this.error(`Poll failed (${this.failures}x):`, err.message);
      if (this.failures >= MAX_FAILURES_BEFORE_UNAVAILABLE) {
        const message = (err.statusCode === 401 || err.statusCode === 403)
          ? this.homey.__('flux.errors.invalid_key')
          : this.homey.__('flux.errors.unreachable');
        await this.setUnavailable(message).catch(this.error);
        if (err.statusCode !== 401 && err.statusCode !== 403) this.rediscover();
      }
    } finally {
      this.polling = false;
    }
  }

  async updateVentilation(data) {
    const mode = data.mode ? String(data.mode).toLowerCase() : null;
    const percent = typeof data.percent === 'number' ? Math.round(data.percent) : null;
    const breeze = Boolean(data.breeze && data.breeze.enable);

    let modeText = this.homey.__('flux.mode.unknown');
    if (mode === 'automatic') modeText = this.homey.__('flux.mode.automatic');
    else if (mode === 'manual') {
      modeText = percent !== null
        ? `${this.homey.__('flux.mode.manual')} (${percent}%)`
        : this.homey.__('flux.mode.manual');
    } else if (mode) modeText = titleCase(mode);

    this.mode = mode;
    await this.setCapabilityValue('flux_mode', modeText).catch(this.error);
    await this.setCapabilityValue('flux_fan_speed', percent).catch(this.error);
    await this.setCapabilityValue('breeze_active', breeze).catch(this.error);

    // Triggers (only on real changes, not on the first poll after start)
    if (this.last.modeText !== undefined && this.last.modeText !== modeText) {
      this.homey.flow.getDeviceTriggerCard('flux_mode_changed')
        .trigger(this, { mode: modeText, speed: percent !== null ? percent : 0 })
        .catch(this.error);
    }
    if (this.last.percent !== undefined && percent !== null && this.last.percent !== percent) {
      this.homey.flow.getDeviceTriggerCard('flux_fan_speed_changed')
        .trigger(this, { speed: percent })
        .catch(this.error);
    }
    if (this.last.breeze !== undefined && this.last.breeze !== breeze) {
      this.homey.flow.getDeviceTriggerCard(breeze ? 'flux_breeze_activated' : 'flux_breeze_deactivated')
        .trigger(this)
        .catch(this.error);
    }
    this.last.modeText = modeText;
    this.last.percent = percent;
    this.last.breeze = breeze;

    // Ventilation limits are shown (read-only) in the device settings.
    const limits = data.limits || {};
    const lower = limits.lower_percent !== undefined ? `${limits.lower_percent}%` : '-';
    const upper = limits.upper_percent !== undefined ? `${limits.upper_percent}%` : '-';
    if (this.getSetting('lower_limit') !== lower || this.getSetting('upper_limit') !== upper) {
      await this.setSettings({ lower_limit: lower, upper_limit: upper }).catch(this.error);
    }
  }

  async updateSensors(data) {
    for (const [key, capability] of Object.entries(SENSOR_CAPABILITIES)) {
      const raw = data[key] && data[key].level;
      if (!raw) continue; // Sensor not installed: no tile for it

      if (!this.hasCapability(capability)) {
        this.log(`Sensor "${key}" detected, adding capability ${capability}`);
        await this.addCapability(capability).catch(this.error);
      }

      const level = titleCase(raw);
      await this.setCapabilityValue(capability, level).catch(this.error);

      const lastKey = `sensor_${key}`;
      if (this.last[lastKey] !== undefined && this.last[lastKey] !== level) {
        this.homey.flow.getDeviceTriggerCard(`flux_${key}_level_changed`)
          .trigger(this, { level })
          .catch(this.error);
      }
      this.last[lastKey] = level;
    }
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
    if (!id || this.rediscovering) return;
    this.rediscovering = true;
    try {
      const found = await discoverFluxDevices({ duration: 4000 });
      const match = found.find((d) => d.id === id);
      if (match && match.ip !== this.getSetting('ip')) {
        this.log(`Unit moved from ${this.getSetting('ip')} to ${match.ip}, updating`);
        await this.setSettings({ ip: match.ip });
        this.createApi();
        await this.poll();
      }
    } catch (err) {
      this.error('Rediscovery failed', err.message);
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

  async setBoost(speed, timer) {
    this.cancelSleep();
    await this.api.setManual(speed, timer);
    this.log(`Boost sent: ${speed}% for ${timer} min`);
    this.refreshSoon();
  }

  async setMinimum(timer) {
    this.cancelSleep();
    await this.api.setMinimum(timer);
    this.log(`Minimum sent for ${timer} min`);
    this.refreshSoon();
  }

  async setAuto() {
    this.cancelSleep();
    await this.api.setAutomatic();
    this.log('Automatic mode sent');
    this.refreshSoon();
  }

  /**
   * Runs at a fixed speed for longer than the Flux's 120 minute limit by
   * re-sending the manual command, then returns to automatic.
   * The end time is stored so the sequence survives an app restart.
   */
  async setSleep(speed, timer) {
    this.cancelSleep();
    const sleep = { speed: Math.round(speed), until: Date.now() + Math.round(timer) * MINUTE };
    await this.setStoreValue('sleep', sleep);
    this.log(`Sleep started: ${sleep.speed}% for ${timer} min`);
    await this.sleepStep(sleep);
  }

  isSleepRunning() {
    const sleep = this.getStoreValue('sleep');
    return Boolean(sleep && sleep.until > Date.now());
  }

  resumeSleep() {
    const sleep = this.getStoreValue('sleep');
    if (!sleep) return;
    if (sleep.until > Date.now()) {
      this.log('Resuming sleep sequence after restart');
      this.sleepStep(sleep).catch((err) => this.error('Resuming sleep failed', err.message));
    } else {
      // The sleep ended while the app wasn't running; finish it.
      this.finishSleep().catch((err) => this.error('Finishing sleep failed', err.message));
    }
  }

  async sleepStep(sleep) {
    this.sleepTimer = null;
    const remaining = Math.ceil((sleep.until - Date.now()) / MINUTE);
    if (remaining <= 0) {
      await this.finishSleep();
      return;
    }

    const chunk = Math.min(SLEEP_CHUNK_MINUTES, remaining);
    try {
      await this.api.setManual(sleep.speed, chunk);
      this.log(`Sleep chunk sent: ${sleep.speed}% for ${chunk} min (${remaining} min left)`);
      this.refreshSoon();
    } catch (err) {
      this.error('Sleep chunk failed, retrying in 1 minute', err.message);
      this.sleepTimer = this.homey.setTimeout(() => this.sleepStep(sleep).catch(this.error), MINUTE);
      return;
    }

    // Last chunk: return to automatic at the end. Otherwise re-send one minute
    // before the current timer runs out so there is no gap.
    const delay = remaining <= SLEEP_CHUNK_MINUTES
      ? sleep.until - Date.now()
      : (chunk - 1) * MINUTE;
    this.sleepTimer = this.homey.setTimeout(() => this.sleepStep(sleep).catch(this.error), Math.max(delay, 1000));
  }

  async finishSleep() {
    this.sleepTimer = null;
    await this.unsetStoreValue('sleep');
    try {
      await this.api.setAutomatic();
      this.log('Sleep finished, back to automatic');
      this.refreshSoon();
    } catch (err) {
      this.error('Could not return to automatic after sleep', err.message);
    }
  }

  cancelSleep() {
    if (this.sleepTimer) {
      this.homey.clearTimeout(this.sleepTimer);
      this.sleepTimer = null;
      this.log('Sleep sequence cancelled');
    }
    if (this.getStoreValue('sleep')) this.unsetStoreValue('sleep').catch(this.error);
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  async onSettings({ newSettings, changedKeys }) {
    if (changedKeys.includes('ip') || changedKeys.includes('api_key')) {
      const api = new FluxApi(newSettings.ip, newSettings.api_key);
      try {
        await api.getVentilation();
      } catch (err) {
        if (err.statusCode === 401 || err.statusCode === 403) {
          throw new Error(this.homey.__('flux.pair.invalid_key'));
        }
        throw new Error(`${this.homey.__('flux.pair.connection_error')}: ${err.message}`);
      }
      this.api = api;
      this.failures = 0;
      this.homey.setTimeout(() => this.poll(), 500);
    }
    if (changedKeys.includes('poll_interval')) {
      this.homey.setTimeout(() => this.schedulePolling(), 0);
    }
  }

  stopTimers() {
    if (this.pollTimer) this.homey.clearInterval(this.pollTimer);
    if (this.sleepTimer) this.homey.clearTimeout(this.sleepTimer);
    if (this.refreshTimer) this.homey.clearTimeout(this.refreshTimer);
    this.pollTimer = null;
    this.sleepTimer = null;
    this.refreshTimer = null;
  }

  async onUninit() {
    // Keep the stored sleep sequence so it resumes after a restart.
    this.stopTimers();
  }

  async onDeleted() {
    this.stopTimers();
    this.log('Renson Flux device deleted');
  }

}

module.exports = RensonFluxDevice;
