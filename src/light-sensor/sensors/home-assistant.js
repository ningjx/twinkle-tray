const fs = require('node:fs');
const { HomeAssistantTransport, getWebSocketUrl, validateConfig } = require('./home-assistant-transport');
const { HomeAssistantBrightness } = require('../home-assistant-brightness');

const defaultHomeAssistant = {
  url: '', entityId: '', smoothingSeconds: 3, threshold: 2, manualPauseMinutes: 5, transition: true
};

// A normal settings message may be queued while a connection is being tested.
// Only the dedicated, verified connection flow can replace the endpoint.
function publicOptions(options, connection = options) {
  const result = { ...defaultHomeAssistant };
  for (const key of Object.keys(result)) {
    const source = key === 'url' || key === 'entityId' ? connection : options;
    if (typeof source?.[key] === typeof result[key]) result[key] = source[key];
  }
  return result;
}

// Neither the plaintext nor its encrypted representation travels with settings
// (settings are logged, sent to the monitor worker and shared between windows).
class HomeAssistantCredentials {
  constructor(file, storage) {
    this.file = file;
    this.storage = storage;
  }

  async read(url) {
    const endpoint = getWebSocketUrl(url);
    if (!endpoint || !fs.existsSync(this.file)) return '';
    const { result } = await this.storage.decryptStringAsync(fs.readFileSync(this.file));
    const saved = JSON.parse(result);
    return saved.endpoint === endpoint ? saved.token : '';
  }

  async encrypt(url, token) {
    if (!await this.storage.isAsyncEncryptionAvailable()) throw new Error('Encryption unavailable');
    return this.storage.encryptStringAsync(JSON.stringify({ endpoint: getWebSocketUrl(url), token }));
  }

  save(encrypted) {
    const temporary = this.file + '.tmp';
    try {
      fs.writeFileSync(temporary, encrypted);
      fs.renameSync(temporary, this.file);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }

  forget() {
    fs.rmSync(this.file, { force: true });
  }
}

class HomeAssistantSensor {
  constructor({ credentials, apply, notify, canAdjust = () => true, Transport = HomeAssistantTransport }) {
    this.name = 'homeAssistant';
    this.credentials = credentials;
    this.notify = notify;
    this.canAdjust = canAdjust;
    this.Transport = Transport;
    this.active = false;
    this.generation = 0;
    this.status = { state: 'disconnected', hasToken: false, currentLux: null, lastReadingAt: null, targets: {}, blocked: false };
    this.brightness = new HomeAssistantBrightness({
      apply,
      onTargets: targets => this._publish({ targets })
    });
  }

  _publish(patch) {
    this.status = { ...this.status, ...patch };
    this.notify(this.status);
  }

  initialize(settings, monitors) {
    this.settings = settings;
    this.setMonitors(monitors);
  }

  setMonitors(monitors) {
    this.brightness.setMonitors(Object.fromEntries(
      Object.entries(monitors).filter(([, monitor]) => this.canAdjust(monitor))
    ));
  }

  setBlocked(blocked) {
    if (blocked === this.status.blocked) return;
    this._publish({ blocked });
    this.brightness.setBlocked(blocked);
  }

  pauseManual(id) {
    if (this.active) this.brightness.pauseManual(id);
  }

  resumeDisplay(key) {
    if (this.controls(key)) this.brightness.resumeDisplay(key);
    return this.status;
  }

  // The time-of-day schedule still runs for all other displays.
  controls(key) {
    return this.active && this.status.hasToken && this.brightness.displays.has(key);
  }

  connect(settings = this.settings) {
    this.active = true;
    this.settings = settings;
    this.brightness.setBlocked(this.status.blocked);
    this.brightness.configure(settings);
    return this.reconnect();
  }

  changeSettings(settings) {
    const old = this.settings.sensors.homeAssistant;
    const next = settings.sensors.homeAssistant;
    this.settings = settings;
    const changed = next.url !== old.url || next.entityId !== old.entityId;
    if (changed) this.brightness.setLux(null);
    this.brightness.configure(settings);
    if (changed) return this.reconnect();
  }

  suspend() {
    this.generation++;
    this.cancelTest?.();
    this.transport?.stop();
    this.transport = null;
    this.brightness.setLux(null);
    this._publish({ state: 'disconnected', error: undefined, currentLux: null, lastReadingAt: null });
  }

  disconnect() {
    this.active = false;
    this.suspend();
    this.brightness.stop();
  }

  forget() {
    this.suspend();
    this.credentials.forget();
    this._publish({ hasToken: false });
    return this.status;
  }

  async reconnect() {
    this.suspend();
    if (!this.active) return;
    const generation = this.generation;
    const { url, entityId } = this.settings.sensors.homeAssistant;
    if (!url) return this._publish({ hasToken: false });
    try {
      const token = await this.credentials.read(url);
      if (generation !== this.generation) return;
      this._publish({ hasToken: !!token });
      this.transport = new this.Transport({
        onStatus: status => this._connection(status),
        onLux: lux => this._reading(lux)
      });
      this.transport.start({ url, entityId, token });
    } catch {
      if (generation === this.generation) this._publish({ state: 'invalid', error: 'storage', hasToken: false });
    }
  }

  _connection({ state, error }) {
    if (state === 'connected') return; // onLux publishes the value and status together.
    this.brightness.setLux(null);
    this._publish({ state, error, currentLux: null, lastReadingAt: null });
  }

  _reading(lux) {
    this._publish({ state: 'connected', error: undefined, currentLux: lux, lastReadingAt: Date.now() });
    this.brightness.setLux(lux);
  }

  // Test on a separate socket. A typo or unreachable host must not interrupt a
  // working connection. Only promote it once an actual lux reading arrives.
  async testAndSave(input, saveConnection) {
    const failed = error => ({ state: 'invalid', error });
    if (!this.active || this.cancelTest) return failed('network');
    const { url, entityId } = input;
    let token = typeof input.token === 'string' ? input.token.trim() : '';
    const generation = this.generation;
    let encrypted;
    try {
      if (!token) token = await this.credentials.read(url);
      const error = validateConfig({ url, entityId, token });
      if (error) return failed(error);
      encrypted = await this.credentials.encrypt(url, token);
    } catch {
      return failed('storage');
    }
    if (generation !== this.generation || this.cancelTest) return failed('network');

    return new Promise(resolve => {
      const cancel = (error = 'network') => {
        if (this.cancelTest !== cancel) return;
        this.cancelTest = null;
        candidate.stop();
        resolve(failed(error));
      };
      const candidate = new this.Transport({
        onStatus: status => {
          if (this.transport === candidate) this._connection(status);
          else if (status.error) cancel(status.error);
        },
        onLux: lux => {
          if (this.transport === candidate) return this._reading(lux);
          if (this.cancelTest !== cancel) return;
          try {
            this.credentials.save(encrypted);
          } catch {
            return cancel('storage');
          }
          this.cancelTest = null;
          this.generation++;
          this.transport?.stop();
          this.transport = candidate;
          this.settings = saveConnection({ url, entityId });
          this._publish({ hasToken: true });
          this._reading(lux);
          resolve(this.status);
        }
      });
      this.cancelTest = cancel;
      candidate.start({ url, entityId, token });
    });
  }
}

module.exports = { HomeAssistantSensor, HomeAssistantCredentials, defaultHomeAssistant, publicOptions };
