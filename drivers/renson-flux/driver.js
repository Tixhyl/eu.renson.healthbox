'use strict';

const { Driver } = require('homey');
const { FluxApi, maskKey } = require('./api');
const { discoverFluxDevices, pickWithKey } = require('./discovery');

function titleCase(value) {
  return String(value).toLowerCase().replace(/(^|\s)\S/g, (c) => c.toUpperCase());
}

const IPV4 = /^((25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

// warranty_number first: it is also the id in the discovery reply, used to find the unit after an IP change.
const SERIAL_KEYS = [
  'warranty_number', 'warrantyNumber', 'serial', 'serial_number', 'serialNumber', 'sn', 'mac', 'mac_address', 'macAddress', 'device_id', 'deviceId', 'id',
];
const NAME_KEYS = ['name', 'device_name', 'deviceName', 'description', 'model', 'product'];

class RensonFluxDriver extends Driver {

  async onInit() {
    this.registerFlowCards();
    let appVersion = '?';
    try {
      appVersion = this.homey.manifest.version;
    } catch (err) { /* not available */ }
    this.log(`Renson Flux driver initialized (app v${appVersion}, Homey v${this.homey.version}, ${this.getDevices().length} Flux device(s) paired)`);
  }

  /**
   * Wraps a flow card listener so every run (and its outcome) ends up in the log.
   */
  flowListener(type, id, fn) {
    return async (args, state) => {
      const { device } = args;
      const rest = {};
      Object.keys(args).filter((k) => k !== 'device').forEach((k) => {
        rest[k] = args[k];
      });
      const name = device ? device.getName() : '?';
      this.log(`[Flow] ${type} "${id}" on "${name}" args=${JSON.stringify(rest)}`);
      try {
        const result = await fn(args, state);
        this.log(`[Flow] ${type} "${id}" on "${name}" -> ${type === 'condition' ? result : 'OK'}`);
        return result;
      } catch (err) {
        this.error(`[Flow] ${type} "${id}" on "${name}" FAILED: ${err.message}`);
        throw err;
      }
    };
  }

  registerFlowCards() {
    const { flow } = this.homey;

    // Actions (mirror the services of the Home Assistant integration)
    flow.getActionCard('flux_set_boost')
      .registerRunListener(this.flowListener('action', 'flux_set_boost', (args) => args.device.setBoost(args.speed, args.timer)));
    flow.getActionCard('flux_set_minimum')
      .registerRunListener(this.flowListener('action', 'flux_set_minimum', (args) => args.device.setMinimum(args.timer)));
    flow.getActionCard('flux_set_maximum')
      .registerRunListener(this.flowListener('action', 'flux_set_maximum', (args) => args.device.setMaximum(args.timer)));
    flow.getActionCard('flux_set_auto')
      .registerRunListener(this.flowListener('action', 'flux_set_auto', (args) => args.device.setAuto()));
    flow.getActionCard('flux_set_sleep')
      .registerRunListener(this.flowListener('action', 'flux_set_sleep', (args) => args.device.setSleep(args.speed, args.timer)));

    // Conditions
    flow.getConditionCard('flux_is_automatic')
      .registerRunListener(this.flowListener('condition', 'flux_is_automatic', async (args) => args.device.getMode() === 'automatic'));
    flow.getConditionCard('flux_breeze_active')
      .registerRunListener(this.flowListener('condition', 'flux_breeze_active', async (args) => args.device.getCapabilityValue('breeze_active') === true));
    flow.getConditionCard('flux_sleep_running')
      .registerRunListener(this.flowListener('condition', 'flux_sleep_running', async (args) => args.device.isSleepRunning()));
    flow.getConditionCard('flux_filter_warning_active')
      .registerRunListener(this.flowListener('condition', 'flux_filter_warning_active', async (args) => args.device.getCapabilityValue('flux_filter_warning') === true));
  }

  async logHomeyAddress(tag) {
    try {
      const address = await this.homey.cloud.getLocalAddress();
      this.log(`${tag} Homey local address: ${address} (the Flux should normally be in the same subnet)`);
    } catch (err) {
      this.log(`${tag} Could not read Homey local address: ${err.message}`);
    }
  }

  async runDiscovery(tag) {
    await this.logHomeyAddress(tag);
    try {
      return await discoverFluxDevices({ log: (...args) => this.log(tag, ...args) });
    } catch (err) {
      this.error(`${tag} Discovery failed unexpectedly:`, err);
      return [];
    }
  }

  /** Validates the IP/key from the pairing screen and logs what was entered (key masked). */
  validateInput(tag, input) {
    const rawIp = (input && input.ip) || '';
    const rawKey = (input && input.apiKey) || '';
    const ip = rawIp.trim();
    const apiKey = rawKey.trim();
    this.log(`${tag} Connect requested: ip="${ip}", key=${maskKey(apiKey)}`
      + `${rawIp !== ip ? ' (spaces around IP removed)' : ''}${rawKey !== apiKey ? ' (spaces around key removed)' : ''}`);
    if (!IPV4.test(ip)) {
      this.log(`${tag} Rejected: "${ip}" is not a valid IPv4 address`);
      throw new Error(this.homey.__('flux.pair.invalid_ip'));
    }
    if (!apiKey) {
      this.log(`${tag} Rejected: empty API key`);
      throw new Error(this.homey.__('flux.pair.missing_key'));
    }
    if (/\s/.test(apiKey)) this.log(`${tag} Warning: the API key contains whitespace inside it`);
    return { ip, apiKey };
  }

  connectError(tag, err) {
    this.error(`${tag} Connection failed: ${err.message}`
      + `${err.statusCode ? ` (HTTP ${err.statusCode})` : ''}${err.code ? ` (code ${err.code})` : ''}`);
    if (err.statusCode === 401 || err.statusCode === 403) {
      return new Error(this.homey.__('flux.pair.invalid_key'));
    }
    return new Error(`${this.homey.__('flux.pair.connection_error')}: ${err.message}`);
  }

  /**
   * Connects to a unit and builds the Homey device description for it.
   * Logs every answer in full, since the exact API shape of the Flux is not documented.
   */
  async buildDevice(tag, { ip, apiKey, discovered }) {
    const api = new FluxApi(ip, apiKey, { log: (...args) => this.log(tag, ...args), verbose: true });
    this.log(`${tag} Testing connection: ${api.describe()}`);

    const global = await api.getGlobal();
    this.log(`${tag} /global fields: ${Object.keys(global).join(', ') || '<none>'}`);

    // Make sure the control endpoint is reachable with this key too.
    const ventilation = await api.getVentilation();
    this.log(`${tag} /ventilation fields: ${Object.keys(ventilation).join(', ') || '<none>'}`);

    // Only for the diagnostics log: which sensors does this unit have?
    try {
      const sensors = await api.getSensors();
      this.log(`${tag} /sensors fields: ${Object.keys(sensors).join(', ') || '<none>'}`);
    } catch (err) {
      this.log(`${tag} /sensors not readable (not fatal): ${err.message}`);
    }

    // The Flux nests its identity: { device_details: { device_type, serial, warranty_number }, ... }
    const details = (global.device_details && typeof global.device_details === 'object') ? global.device_details : {};
    let idInfo = pickWithKey(details, SERIAL_KEYS);
    let idSource = '/global device_details';
    if (!idInfo.value) {
      idInfo = pickWithKey(global, SERIAL_KEYS);
      idSource = '/global';
    }
    let uniqueId = idInfo.value;
    if (uniqueId) {
      this.log(`${tag} Unique id from ${idSource} field "${idInfo.key}": ${uniqueId}`);
    } else if (discovered && discovered.id) {
      uniqueId = discovered.id;
      this.log(`${tag} No id in /global, using id from discovery reply: ${uniqueId}`);
    } else {
      this.log(`${tag} WARNING: no serial found in /global or discovery; falling back to the IP as unique id. `
        + 'The same unit could then be added twice if its IP changes.');
    }

    const info = {
      model: (discovered && discovered.model) || details.device_type || '-',
      firmware: (discovered && discovered.firmware) || '-',
      serial: details.serial || (discovered && discovered.serial) || '-',
      warranty_number: details.warranty_number || (discovered && discovered.id) || '-',
    };
    this.log(`${tag} Unit info: ${JSON.stringify(info)}`);

    const nameInfo = pickWithKey(global, NAME_KEYS);
    let name = nameInfo.value;
    if (name) {
      this.log(`${tag} Name from /global field "${nameInfo.key}": ${name}`);
    } else if (discovered && discovered.model) {
      name = `Renson ${titleCase(discovered.model)}`;
      this.log(`${tag} Name from discovery model "${discovered.model}": ${name}`);
    } else {
      name = 'Renson Flux';
      this.log(`${tag} No name found, using default: ${name}`);
    }

    const device = {
      name,
      data: {
        // Prefer a hardware id so the same unit can't be added twice and survives IP changes.
        id: uniqueId ? `flux-${uniqueId}` : `flux-ip-${ip}`,
      },
      settings: {
        ip,
        api_key: apiKey,
        model: info.model,
        firmware: info.firmware,
        serial: info.serial,
        warranty_number: info.warranty_number,
      },
      store: {
        discovery_id: (discovered && discovered.id) || uniqueId || null,
      },
    };

    const existing = this.getDevices().find((d) => d.getData().id === device.data.id);
    if (existing) {
      this.log(`${tag} Note: a device with id ${device.data.id} is already paired ("${existing.getName()}"); Homey will hide it in the list`);
    }
    this.log(`${tag} Device ready to add: name="${device.name}", id=${device.data.id}, discovery_id=${device.store.discovery_id}, ip=${ip}`);
    return device;
  }

  async onPair(session) {
    const tag = '[Pair]';
    let discovered = [];
    let pendingDevice = null;
    this.log(`${tag} Pairing session started`);

    session.setHandler('showView', async (viewId) => {
      this.log(`${tag} Showing view "${viewId}"`);
    });

    session.setHandler('discover', async () => {
      discovered = await this.runDiscovery(tag);
      return discovered.map((d) => ({ ip: d.ip, name: d.name || d.type || 'Renson', type: d.type }));
    });

    session.setHandler('connect', async (input) => {
      const { ip, apiKey } = this.validateInput(tag, input);
      const match = discovered.find((d) => d.ip === ip);
      this.log(`${tag} IP ${ip} was ${match ? '' : 'NOT '}found by discovery`);
      try {
        pendingDevice = await this.buildDevice(tag, { ip, apiKey, discovered: match });
      } catch (err) {
        pendingDevice = null;
        throw this.connectError(tag, err);
      }
      return { name: pendingDevice.name };
    });

    session.setHandler('uiLog', async (message) => {
      this.log(`${tag} [Screen] ${String(message).slice(0, 300)}`);
    });

    session.setHandler('list_devices', async () => {
      if (!pendingDevice) {
        // Reached without a successful Connect (e.g. via Back/Next): explain instead of "no devices found".
        this.log(`${tag} list_devices reached without a successful connect step, asking the user to connect first`);
        throw new Error(this.homey.__('flux.pair.connect_first'));
      }
      this.log(`${tag} list_devices: returning "${pendingDevice.name}" (${pendingDevice.data.id})`);
      return [pendingDevice];
    });

    session.setHandler('disconnect', async () => {
      this.log(`${tag} Pairing session closed`);
    });
  }

  async onRepair(session, device) {
    const tag = `[Repair "${device.getName()}"]`;
    this.log(`${tag} Repair session started (current ip=${device.getSetting('ip')}, key=${maskKey(device.getSetting('api_key'))})`);

    session.setHandler('uiLog', async (message) => {
      this.log(`${tag} [Screen] ${String(message).slice(0, 300)}`);
    });

    session.setHandler('getSettings', async () => ({
      ip: device.getSetting('ip'),
      apiKey: device.getSetting('api_key'),
    }));

    session.setHandler('discover', async () => {
      const found = await this.runDiscovery(tag);
      return found.map((d) => ({ ip: d.ip, name: d.name || d.type || 'Renson', type: d.type }));
    });

    session.setHandler('connect', async (input) => {
      const { ip, apiKey } = this.validateInput(tag, input);
      const api = new FluxApi(ip, apiKey, { log: (...args) => this.log(tag, ...args), verbose: true });
      try {
        await api.getVentilation();
      } catch (err) {
        throw this.connectError(tag, err);
      }
      await device.setSettings({ ip, api_key: apiKey });
      this.log(`${tag} New connection settings saved, reconnecting`);
      await device.reconnect();
      return { name: device.getName() };
    });

    session.setHandler('disconnect', async () => {
      this.log(`${tag} Repair session closed`);
    });
  }

}

module.exports = RensonFluxDriver;
