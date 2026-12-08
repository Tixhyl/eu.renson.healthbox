'use strict';

const { Device } = require('homey');
const { HealthboxApi, maskKey, warrantyNumberOf } = require('./api');
const { SHARED_SETTINGS } = require('./connection');

const TIMEPICKER_SECONDS = {
  '15m': 15 * 60,
  '1h': 60 * 60,
  '2h': 2 * 60 * 60,
  '5h': 5 * 60 * 60,
  '8h': 8 * 60 * 60,
  '12h': 12 * 60 * 60,
};

// Room sensors in /data/current (they need the API key) and the capability each one fills.
const ROOM_SENSORS = [
  {
    type: 'indoor temperature', parameter: 'temperature', capability: 'measure_temperature', decimals: 1,
  },
  {
    type: 'indoor relative humidity', parameter: 'humidity', capability: 'measure_humidity', decimals: 0,
  },
  {
    type: 'indoor CO2', parameter: 'concentration', capability: 'measure_co2', decimals: 0,
  },
  {
    type: 'indoor air quality index', parameter: 'index', capability: 'measure_airqualityindex', decimals: 0,
  },
  {
    type: 'indoor volatile organic compounds', parameter: 'concentration', capability: 'measure_voc', decimals: 1,
  },
];

function dig(obj, ...path) {
  return path.reduce((value, key) => (value !== undefined && value !== null ? value[key] : undefined), obj);
}

/** Numbers arrive as numbers or as strings ("50"); anything else is "no value". */
function toNumber(value, decimals) {
  if (value === undefined || value === null || value === '' || typeof value === 'boolean') return null;
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  const factor = 10 ** decimals;
  return Math.round(number * factor) / factor;
}

function formatDuration(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(Math.floor(total / 3600))}:${pad(Math.floor((total % 3600) / 60))}:${pad(total % 60)}`;
}

/**
 * A device of a Healthbox 3.0: either the ventilation unit (data id "<warranty>#box")
 * or one of its rooms ("<warranty>#<room>"). The ids are the ones every version since
 * v1.0.1 paired with, so existing devices keep working.
 */
class HealthboxDevice extends Device {

  get healthboxId() {
    const id = String(this.getData().id);
    return id.includes('#') ? id.split('#')[0] : id;
  }

  get roomId() {
    const id = this.getStoreValue('id');
    return id === undefined || id === null ? String(this.getData().id).split('#')[1] : String(id);
  }

  isBox() {
    return String(this.getData().id).endsWith('#box') || this.getStoreValue('id') === -1;
  }

  dlog(...args) {
    this.log(`[${this.getName()}]`, ...args);
  }

  async onInit() {
    this.lastValues = {};
    await this.migrateSettings();
    if (this.isBox() && !this.hasCapability('measure_airqualityindex')) {
      await this.addCapability('measure_airqualityindex').catch(this.error);
    }
    // Only test builds of v1.7.0 added this (the fan's control voltage, confusing as a tile); no release had it.
    if (this.isBox() && this.hasCapability('measure_voltage')) {
      await this.removeCapability('measure_voltage').catch(this.error);
      this.dlog('Removed the fan voltage tile added by a test build');
    }
    this.registerMultipleCapabilityListener(['boost', 'timepicker', 'level'], (values) => this.onUiChange(values), 500);
    this.connection = this.driver.connectionFor(this.healthboxId);
    this.connection.register(this);
    this.dlog(`Ready as ${this.isBox() ? 'ventilation unit' : `room ${this.roomId}`} of Healthbox ${this.healthboxId}`);
  }

  /**
   * Up to v1.5.x the IP and API key lived in the app settings (one Healthbox per Homey).
   * Copies them into this device's settings once; the app settings are left untouched,
   * so going back to an older version still works.
   */
  async migrateSettings() {
    if (this.getStoreValue('settings_version') >= 1) return;
    const settings = this.getSettings();
    const update = {};
    const appIp = this.homey.settings.get('ip');
    const appKey = this.homey.settings.get('api_key');
    if (!settings.ip) {
      const ip = appIp || this.getStoreValue('address');
      if (ip) update.ip = String(ip).trim();
    }
    if (!settings.api_key && appKey) update.api_key = String(appKey).trim();
    if (!settings.healthbox_id) update.healthbox_id = this.healthboxId;
    if (Object.keys(update).length) {
      await this.setSettings(update);
      this.dlog(`Moved connection settings from the app settings to the device: ip ${update.ip || settings.ip || '<none>'}, api key ${update.api_key ? maskKey(update.api_key) : 'not set'}`);
    }
    await this.setStoreValue('settings_version', 1);
  }

  async onAdded() {
    // Defaults for the boost controls (level 1 = 100 %).
    await Promise.all([
      this.setCapabilityValue('boost', false),
      this.setCapabilityValue('level', 1),
      this.setCapabilityValue('timepicker', '15m'),
    ]).catch((err) => this.error('Could not set defaults:', err.message));
  }

  async onSettings({ newSettings, changedKeys }) {
    const shared = changedKeys.filter((key) => SHARED_SETTINGS.includes(key));
    if (!shared.length) return undefined;
    this.dlog(`Settings changed: ${shared.join(', ')}`);
    let message;
    if (changedKeys.includes('ip')) {
      const ip = String(newSettings.ip || '').trim();
      if (!/^[a-zA-Z0-9.-]+(:\d{1,5})?$/.test(ip)) throw new Error(this.homey.__('healthbox.errors.invalid_ip'));
      let reportedId;
      try {
        reportedId = warrantyNumberOf(await new HealthboxApi(ip, { timeout: 5000 }).getCurrent());
      } catch (err) {
        this.dlog(`New IP ${ip} does not answer (yet): ${err.message}`);
        message = this.homey.__('healthbox.settings.saved_unreachable').replace('__ip__', ip);
      }
      if (reportedId && reportedId !== this.healthboxId) {
        throw new Error(this.homey.__('healthbox.errors.other_healthbox').replace('__ip__', ip));
      }
    }
    await this.connection.applyFromDevice(this, newSettings);
    return message;
  }

  async onDeleted() {
    this.dlog('Deleted');
    if (this.connection) this.connection.unregister(this);
  }

  async onUninit() {
    if (this.connection) this.connection.unregister(this);
  }

  // ---- values -----------------------------------------------------------------

  /** Sets a capability (adding it when the Healthbox starts reporting it). Returns true when the value changed. */
  async setValue(capability, value) {
    if (value === null || value === undefined) return false;
    if (!this.hasCapability(capability)) {
      this.dlog(`Adding capability ${capability}`);
      await this.addCapability(capability);
    }
    if (this.getCapabilityValue(capability) === value) return false;
    await this.setCapabilityValue(capability, value);
    return true;
  }

  async trigger(card, tokens) {
    await this.homey.flow.getDeviceTriggerCard(card).trigger(this, tokens)
      .catch((err) => this.error(`Trigger ${card} failed:`, err.message));
  }

  /** Fires a "changed" trigger when a known value changes (not for the first value after start). */
  async triggerOnChange(card, key, value) {
    const previous = this.lastValues[key];
    this.lastValues[key] = value;
    if (value === null || previous === undefined || previous === value) return;
    await this.trigger(card, { [key]: value });
  }

  async updateRoom(room, boost) {
    if (!room) {
      if (!this.missingLogged) this.dlog(`Room ${this.roomId} is not reported by the Healthbox any more`);
      this.missingLogged = true;
      await this.setUnavailable(this.homey.__('healthbox.errors.room_missing'));
      return;
    }
    this.missingLogged = false;
    if (!this.getAvailable()) await this.setAvailable();

    const actuators = Array.isArray(room.actuator) ? room.actuator : [];
    const actuator = actuators.find((a) => a && a.type === 'air valve') || actuators[0];
    const rawFlow = toNumber(dig(actuator, 'parameter', 'flow_rate', 'value'), 3);
    const flow = rawFlow === null ? null : toNumber(rawFlow, 1);
    await this.setValue('measure_flowrate', flow);
    await this.triggerOnChange('measure_flowrate_changed', 'measure_flowrate', flow);

    // Ventilation rate: current flow as a percentage of the room's nominal flow (as the Renson app shows it).
    const nominal = toNumber(dig(room, 'parameter', 'nominal', 'value'), 3);
    if (rawFlow !== null && nominal > 0) await this.setValue('ventilation_rate', Math.round((rawFlow / nominal) * 100));

    if (typeof room.profile_name === 'string' && room.profile_name.trim()) {
      await this.setValue('ventilation_profile', this.translated('profile', room.profile_name));
    }

    if (Array.isArray(room.sensor)) {
      for (const sensor of room.sensor) {
        const known = sensor && ROOM_SENSORS.find((s) => s.type === sensor.type);
        // A sensor can be listed without values (seen for VOC); its capability is then not added.
        if (known) {
          await this.setValue(known.capability, toNumber(dig(sensor, 'parameter', known.parameter, 'value'), known.decimals));
        } else if (sensor && sensor.type && !this.unknownSensorsLogged) {
          this.dlog(`Unknown sensor type "${sensor.type}": ${JSON.stringify(sensor.parameter).slice(0, 300)}`);
          this.unknownSensorsLogged = true;
        }
      }
    }

    if (boost) {
      if (typeof boost.enable === 'boolean') {
        const previous = this.lastValues.boost;
        await this.setValue('boost', boost.enable);
        this.lastValues.boost = boost.enable;
        if (previous !== undefined && previous !== boost.enable) {
          await this.trigger(boost.enable ? 'room_boost_started' : 'room_boost_stopped', {});
        }
      }
      const level = toNumber(boost.level, 0);
      if (level !== null) await this.setValue('level', Math.min(2, Math.max(0, level / 100)));
      if (boost.remaining !== undefined) await this.setValue('timeleft', formatDuration(boost.remaining));
    }
  }

  async updateBox(current, fan, anyBoost) {
    if (!this.getAvailable()) await this.setAvailable();
    if (fan) {
      const rpm = toNumber(fan.rpm, 0);
      await this.setValue('measure_rpm', rpm);
      await this.triggerOnChange('measure_rpm_changed', 'measure_rpm', rpm);
      const flow = toNumber(fan.flow, 1);
      await this.setValue('measure_flowrate', flow);
      await this.triggerOnChange('measure_flowrate_changed', 'measure_flowrate', flow);
      await this.setValue('measure_power', toNumber(fan.power, 1));
      await this.setValue('fan_pressure', toNumber(fan.pressure, 1));
    }
    const sensors = Array.isArray(current.sensor) ? current.sensor : [];
    const aqiSensor = sensors.find((s) => s && s.type === 'global air quality index') || sensors[0];
    const aqi = toNumber(dig(aqiSensor, 'parameter', 'index', 'value'), 0);
    await this.setValue('measure_airqualityindex', aqi);
    await this.triggerOnChange('measure_airqualityindex_changed', 'measure_airqualityindex', aqi);

    // The Healthbox names what drives the air quality index (only when it is high) and in which room.
    const pollutant = dig(aqiSensor, 'parameter', 'main_pollutant', 'value');
    if (pollutant !== undefined) {
      const where = dig(aqiSensor, 'parameter', 'room', 'value');
      const text = String(pollutant).trim()
        ? `${this.translated('pollutant', pollutant)}${where ? ` (${where})` : ''}`
        : this.homey.__('healthbox.pollutant.none');
      await this.setValue('main_pollutant', text);
    }
    if (anyBoost !== null) await this.setValue('boost', anyBoost);
  }

  /** Number of errors the Healthbox reports (GET /v2/device/error), read now and then. */
  async updateErrors(count) {
    await this.setValue('error_count', count);
  }

  /** "indoor CO2" -> "CO2", "health" -> "Health"; unknown values are shown as they come. */
  translated(group, value) {
    const key = String(value).trim().toLowerCase().replace(/^indoor /, '')
      .replace(/[^a-z0-9]+/g, '_');
    const text = this.homey.__(`healthbox.${group}.${key}`);
    if (text && !text.startsWith('healthbox.')) return text;
    const raw = String(value).trim();
    return raw.charAt(0).toUpperCase() + raw.slice(1);
  }

  // ---- commands ---------------------------------------------------------------

  /** Boost, level or time changed on the device screen. */
  async onUiChange(values) {
    await this.boost(values, 'device screen');
  }

  /**
   * Same request as v1.5.x builds, so boosts behave exactly as before.
   * values: { boost?: boolean, level?: 0..2 (1 = 100 %), timepicker?: '15m'..'12h', seconds?: number }
   * The ventilation unit boosts its rooms; a room boosts itself.
   */
  async boost(values, source) {
    const payload = { enable: true };
    if ('boost' in values) payload.enable = values.boost;
    else if (!this.getCapabilityValue('boost')) {
      // Changing level or time starts a boost.
      await this.setCapabilityValue('boost', true).catch(() => {});
    }
    if ('timepicker' in values) {
      payload.timeout = TIMEPICKER_SECONDS[values.timepicker] || TIMEPICKER_SECONDS['15m'];
      payload.default_timeout = payload.timeout;
    }
    if ('seconds' in values) {
      payload.timeout = Math.max(1, Math.round(Number(values.seconds) || TIMEPICKER_SECONDS['15m']));
      payload.default_timeout = payload.timeout;
    }
    if ('level' in values) {
      payload.level = Math.round(Number(values.level) * 100);
      payload.default_level = payload.level;
    }
    if (this.isBox() && payload.enable) {
      // The unit fills in its own time and level for every room.
      if (!('timeout' in payload)) {
        // v1.5.x fell back to 15 seconds here when no time was chosen yet; 15 minutes is what was meant.
        payload.timeout = TIMEPICKER_SECONDS[this.getCapabilityValue('timepicker')] || TIMEPICKER_SECONDS['15m'];
        payload.default_timeout = payload.timeout;
      }
      if (!('level' in payload)) {
        const level = Number(this.getCapabilityValue('level'));
        // A level of 100 (v1.5.x set that on new devices) means 100 %, not 10000 %.
        payload.level = Math.round((Number.isFinite(level) && level > 0 && level <= 2 ? level : 1) * 100);
        payload.default_level = payload.level;
      }
    }
    const rooms = this.isBox() ? this.connection.boostTargets() : [this.roomId];
    await this.connection.boostRooms(rooms, payload, `${source}, "${this.getName()}"`);
  }

}

module.exports = HealthboxDevice;
