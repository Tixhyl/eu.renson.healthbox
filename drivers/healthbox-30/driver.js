'use strict';

const { Driver } = require('homey');
const {
  HealthboxApi, maskKey, warrantyNumberOf, deviceNameOf, roomsOf,
} = require('./api');
const { discoverHealthboxes } = require('./discovery');
const { HealthboxConnection } = require('./connection');

const BOX_CAPABILITIES = [
  'measure_rpm',
  'measure_power',
  'measure_flowrate',
  'boost',
  'level',
  'timepicker',
  'measure_airqualityindex',
];
const ROOM_CAPABILITIES = ['measure_flowrate', 'boost', 'timeleft', 'level', 'timepicker'];
const SENSOR_CAPABILITIES = {
  'indoor temperature': 'measure_temperature',
  'indoor relative humidity': 'measure_humidity',
  'indoor CO2': 'measure_co2',
  'indoor air quality index': 'measure_airqualityindex',
  'indoor volatile organic compounds': 'measure_voc',
};

function validHost(ip) {
  return /^[a-zA-Z0-9.-]+(:\d{1,5})?$/.test(ip);
}

class HealthboxDriver extends Driver {

  async onInit() {
    this.connections = this.connections || new Map();
    this.log(`Healthbox driver started (app v${this.homey.manifest.version})`);
    this.registerFlows();
  }

  // ---- connections (one per Healthbox) ----------------------------------------

  connectionFor(id) {
    this.connections = this.connections || new Map();
    if (!this.connections.has(id)) this.connections.set(id, new HealthboxConnection(this, id));
    return this.connections.get(id);
  }

  removeConnection(id) {
    this.connections.delete(id);
  }

  /** One discovery at a time; pairing and IP recovery share a running one. */
  discover() {
    if (!this.discovering) {
      this.discovering = discoverHealthboxes({ log: (...args) => this.log(...args) })
        .finally(() => {
          this.discovering = null;
        });
    }
    return this.discovering;
  }

  // ---- pairing ----------------------------------------------------------------

  async onPair(session) {
    let discovered = [];
    let pending = null;

    session.setHandler('uiLog', async (message) => {
      this.log('[Pair screen]', String(message).slice(0, 300));
    });

    session.setHandler('discover', async () => {
      discovered = await this.discover();
      return discovered.map((healthbox) => ({
        id: healthbox.id,
        ip: healthbox.ip,
        name: healthbox.name,
        known: this.connections.has(healthbox.id),
      }));
    });

    session.setHandler('connect', async (input) => {
      const ip = String((input && input.ip) || '').trim();
      const apiKey = String((input && input.apiKey) || '').trim();
      this.log(`[Pair] Connect to ${ip || '<empty>'}, api key ${maskKey(apiKey)}`);
      if (!validHost(ip)) throw new Error(this.homey.__('healthbox.pair.invalid_ip'));

      const api = new HealthboxApi(ip, { timeout: 8000, log: (...args) => this.log('[Pair]', ...args) });
      let current;
      try {
        current = await api.getCurrent();
      } catch (err) {
        this.log(`[Pair] ${ip} does not answer: ${err.message}`);
        throw new Error(this.homey.__('healthbox.pair.connection_error').replace('__ip__', ip));
      }
      if (!current || typeof current !== 'object' || !current.room) {
        this.log(`[Pair] ${ip} answered, but not like a Healthbox: ${JSON.stringify(current).slice(0, 300)}`);
        throw new Error(this.homey.__('healthbox.pair.not_a_healthbox').replace('__ip__', ip));
      }

      // The warranty number is the id every Healthbox device has been paired with.
      const fromDiscovery = discovered.find((healthbox) => healthbox.ip === ip);
      const id = (fromDiscovery && fromDiscovery.id) || warrantyNumberOf(current);
      if (!id) {
        this.log('[Pair] No warranty number from discovery or /data/current');
        throw new Error(this.homey.__('healthbox.pair.no_id'));
      }

      const existing = this.connections.get(id);
      const key = apiKey || (existing && existing.apiKey) || '';
      if (!apiKey && key) this.log('[Pair] No key entered, using the key of the devices already paired');
      if (key) {
        let state;
        try {
          state = await api.ensureKey(key, { force: Boolean(apiKey) });
        } catch (err) {
          this.log(`[Pair] Could not check the API key: ${err.message}`);
        }
        if (state === 'invalid') throw new Error(this.homey.__('healthbox.pair.invalid_key'));
      }

      if (existing) {
        // Pairing again fixes the IP and key of the devices that are already there.
        await existing.update({ ip, api_key: key }, 'pairing');
      }

      pending = {
        id, ip, apiKey: key, current, firmware: fromDiscovery && fromDiscovery.firmware, existing,
      };
      const rooms = roomsOf(current);
      this.log(`[Pair] Connected to Healthbox ${id} at ${ip}: ${rooms.length} room(s), key ${key ? 'set' : 'not set'}`);
      return { id, rooms: rooms.length };
    });

    session.setHandler('list_devices', async () => {
      if (!pending) throw new Error(this.homey.__('healthbox.pair.connect_first'));
      return this.buildDevices(pending);
    });
  }

  async buildDevices({
    id, ip, apiKey, current, firmware, existing,
  }) {
    const settings = {
      ip,
      api_key: apiKey,
      auto_ip: existing ? existing.autoIp : true,
      poll_interval: existing ? existing.pollInterval : 10,
      healthbox_id: id,
      firmware: firmware || '',
    };
    const api = new HealthboxApi(ip, { timeout: 8000 });
    const devices = [];

    await Promise.all(roomsOf(current).map(async (room) => {
      // Rooms without a boost endpoint cannot be controlled (v1.5.x skipped them too).
      try {
        await api.getBoost(room.id);
      } catch (err) {
        this.log(`[Pair] Room ${room.id} "${room.name}" skipped, no boost endpoint: ${err.message}`);
        return;
      }
      const sensors = Array.isArray(room.data.sensor) ? room.data.sensor : [];
      const capabilities = ROOM_CAPABILITIES.slice();
      sensors.forEach((sensor) => {
        const capability = sensor && SENSOR_CAPABILITIES[sensor.type];
        if (capability && !capabilities.includes(capability)) capabilities.push(capability);
      });
      devices.push({
        name: room.name || `Room ${room.id}`,
        class: 'other',
        data: { id: `${id}#${room.id}` },
        store: { address: ip, id: room.id, settings_version: 1 },
        settings,
        capabilities,
        icon: '/room.svg',
      });
    }));
    devices.sort((a, b) => a.data.id.localeCompare(b.data.id, undefined, { numeric: true }));

    devices.push({
      name: deviceNameOf(current) || 'Healthbox 3.0',
      class: 'fan',
      data: { id: `${id}#box` },
      store: { address: ip, id: -1, settings_version: 1 },
      settings,
      capabilities: BOX_CAPABILITIES,
    });

    this.log(`[Pair] Offering ${devices.length} device(s): ${devices.map((d) => `${d.data.id} "${d.name}"`).join(', ')}`);
    return devices;
  }

  // ---- flows ------------------------------------------------------------------

  /** Rooms of the Healthbox the flow card belongs to, in the shape v1.5.x stored in flows. */
  roomChoices(box, query) {
    const rooms = this.getDevices().filter((device) => !device.isBox()
      && (!box || device.healthboxId === box.healthboxId));
    const results = [{ name: this.homey.__('rooms'), allrooms: true }]
      .concat(rooms.map((device) => ({ name: device.getName(), allrooms: false, data: device.getData() })));
    const text = String(query || '').toLowerCase();
    return results.filter((result) => result.name.toLowerCase().includes(text));
  }

  /** The device an autocomplete choice points at, or the ventilation unit for "All rooms". */
  deviceForChoice(args) {
    if (!args.rooms || args.rooms.allrooms) return args.device;
    try {
      return this.getDevice(args.rooms.data);
    } catch (err) {
      throw new Error(this.homey.__('healthbox.errors.room_not_found'));
    }
  }

  registerFlows() {
    const flowListener = (card, fn) => async (args, state) => {
      const name = args.device ? args.device.getName() : '?';
      this.log(`[Flow] ${card} on "${name}"`);
      try {
        return await fn(args, state);
      } catch (err) {
        this.error(`[Flow] ${card} on "${name}" failed:`, err.message);
        throw err;
      }
    };

    const setFlowrate = this.homey.flow.getActionCard('set-flowrate');
    setFlowrate.registerArgumentAutocompleteListener('rooms', async (query, args) => this.roomChoices(args.device, query));
    setFlowrate.registerRunListener(flowListener('set-flowrate', async (args) => {
      const values = { boost: true, level: args.flowrate / 100.0, seconds: args.activationtime };
      await this.deviceForChoice(args).boost(values, 'flow set-flowrate');
    }));

    const stopBoost = this.homey.flow.getActionCard('stop-boost');
    stopBoost.registerArgumentAutocompleteListener('rooms', async (query, args) => this.roomChoices(args.device, query));
    stopBoost.registerRunListener(flowListener('stop-boost', async (args) => {
      await this.deviceForChoice(args).boost({ boost: false }, 'flow stop-boost');
    }));

    this.homey.flow.getActionCard('room_boost_start').registerRunListener(flowListener('room_boost_start', async (args) => {
      await args.device.boost({ boost: true, level: args.level / 100.0, seconds: args.minutes * 60 }, 'flow room_boost_start');
    }));
    this.homey.flow.getActionCard('room_boost_stop').registerRunListener(flowListener('room_boost_stop', async (args) => {
      await args.device.boost({ boost: false }, 'flow room_boost_stop');
    }));
    this.homey.flow.getConditionCard('room_boost_active').registerRunListener(async (args) => args.device.getCapabilityValue('boost') === true);
  }

}

module.exports = HealthboxDriver;
