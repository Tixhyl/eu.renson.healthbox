'use strict';

const { Driver } = require('homey');
const { FluxApi } = require('./api');
const { discoverFluxDevices, pick } = require('./discovery');

const IPV4 = /^((25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

class RensonFluxDriver extends Driver {

  async onInit() {
    this.registerFlowCards();
    this.log('Renson Flux driver has been initialized');
  }

  registerFlowCards() {
    const { flow } = this.homey;

    // Actions (mirror the services of the Home Assistant integration)
    flow.getActionCard('flux_set_boost')
      .registerRunListener(async (args) => args.device.setBoost(args.speed, args.timer));
    flow.getActionCard('flux_set_minimum')
      .registerRunListener(async (args) => args.device.setMinimum(args.timer));
    flow.getActionCard('flux_set_auto')
      .registerRunListener(async (args) => args.device.setAuto());
    flow.getActionCard('flux_set_sleep')
      .registerRunListener(async (args) => args.device.setSleep(args.speed, args.timer));

    // Conditions
    flow.getConditionCard('flux_is_automatic')
      .registerRunListener(async (args) => args.device.getMode() === 'automatic');
    flow.getConditionCard('flux_breeze_active')
      .registerRunListener(async (args) => args.device.getCapabilityValue('breeze_active') === true);
    flow.getConditionCard('flux_sleep_running')
      .registerRunListener(async (args) => args.device.isSleepRunning());
  }

  /**
   * Connects to a unit and builds the Homey device description for it.
   */
  async buildDevice({ ip, apiKey, discovered }) {
    const api = new FluxApi(ip, apiKey);
    const global = await api.getGlobal();
    this.log('Flux /global answer from', ip, JSON.stringify(global));

    // Make sure the control endpoint is reachable with this key too.
    const ventilation = await api.getVentilation();
    this.log('Flux /ventilation answer from', ip, JSON.stringify(ventilation));

    const serial = pick(global, [
      'serial', 'serial_number', 'serialNumber', 'sn',
      'warranty_number', 'warrantyNumber', 'mac', 'mac_address', 'macAddress', 'device_id', 'deviceId', 'id',
    ]) || (discovered && discovered.id);

    const name = pick(global, ['name', 'device_name', 'deviceName', 'description', 'model', 'product'])
      || (discovered && discovered.name)
      || 'Renson Flux';

    return {
      name: name === 'Renson Flux' ? `Renson Flux (${ip})` : name,
      data: {
        // Prefer a hardware id so the same unit can't be added twice and survives IP changes.
        id: serial ? `flux-${serial}` : `flux-ip-${ip}`,
      },
      settings: {
        ip,
        api_key: apiKey,
      },
      store: {
        discovery_id: (discovered && discovered.id) || serial || null,
      },
    };
  }

  async onPair(session) {
    let discovered = [];
    let pendingDevice = null;

    session.setHandler('discover', async () => {
      try {
        discovered = await discoverFluxDevices({ log: (...args) => this.log(...args) });
      } catch (err) {
        this.error('Discovery failed', err);
        discovered = [];
      }
      return discovered.map((d) => ({ ip: d.ip, name: d.name || d.type || 'Renson', type: d.type }));
    });

    session.setHandler('connect', async ({ ip, apiKey }) => {
      ip = (ip || '').trim();
      apiKey = (apiKey || '').trim();
      if (!IPV4.test(ip)) throw new Error(this.homey.__('flux.pair.invalid_ip'));
      if (!apiKey) throw new Error(this.homey.__('flux.pair.missing_key'));

      try {
        pendingDevice = await this.buildDevice({
          ip,
          apiKey,
          discovered: discovered.find((d) => d.ip === ip),
        });
      } catch (err) {
        this.error('Pair connect failed', err.message);
        if (err.statusCode === 401 || err.statusCode === 403) {
          throw new Error(this.homey.__('flux.pair.invalid_key'));
        }
        throw new Error(`${this.homey.__('flux.pair.connection_error')}: ${err.message}`);
      }
      return { name: pendingDevice.name };
    });

    session.setHandler('list_devices', async () => (pendingDevice ? [pendingDevice] : []));
  }

  async onRepair(session, device) {
    session.setHandler('getSettings', async () => ({
      ip: device.getSetting('ip'),
      apiKey: device.getSetting('api_key'),
    }));

    session.setHandler('discover', async () => {
      const found = await discoverFluxDevices({ log: (...args) => this.log(...args) }).catch(() => []);
      return found.map((d) => ({ ip: d.ip, name: d.name || d.type || 'Renson', type: d.type }));
    });

    session.setHandler('connect', async ({ ip, apiKey }) => {
      ip = (ip || '').trim();
      apiKey = (apiKey || '').trim();
      if (!IPV4.test(ip)) throw new Error(this.homey.__('flux.pair.invalid_ip'));
      if (!apiKey) throw new Error(this.homey.__('flux.pair.missing_key'));
      const api = new FluxApi(ip, apiKey);
      try {
        await api.getVentilation();
      } catch (err) {
        if (err.statusCode === 401 || err.statusCode === 403) {
          throw new Error(this.homey.__('flux.pair.invalid_key'));
        }
        throw new Error(`${this.homey.__('flux.pair.connection_error')}: ${err.message}`);
      }
      await device.setSettings({ ip, api_key: apiKey });
      await device.reconnect();
      return { name: device.getName() };
    });
  }

}

module.exports = RensonFluxDriver;
