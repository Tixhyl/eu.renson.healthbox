'use strict';

const Homey = require('homey');

class RensonApp extends Homey.App {

  async onInit() {
    // The version tells which build (and so which branch) a diagnostics report comes from.
    this.log(`Renson app v${this.homey.manifest.version} started (Homey ${this.homey.version})`);
  }

}

module.exports = RensonApp;
