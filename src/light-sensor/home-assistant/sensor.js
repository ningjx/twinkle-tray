const fs = require('node:fs');
const { HomeAssistantTransport, getWebSocketUrl, validateConfig } = require('./transport');
const { HomeAssistantBrightness, isValidCurve } = require('./brightness');

const defaultHomeAssistant = {
  url: '', entityId: '', smoothingSeconds: 3, threshold: 2, manualPauseMinutes: 5, transition: true, step: 5, displays: {}
};

function sanitizeDisplays(value) {
  const displays = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return displays;
  for (const [key, entry] of Object.entries(value)) {
    if (!entry || typeof entry !== 'object') continue;
    displays[key] = { enabled: entry.enabled === true };
    if (isValidCurve(entry.curve)) {
      displays[key].curve = entry.curve.map(point => ({ lux: point.lux, brightness: point.brightness }));
    }
  }
  return displays;
}

// Settings written before displays had a dedicated section kept them in the
// shared monitorSettings, where other sensors could inherit them. Copy them
// once and remove the curve entries, which only this feature writes; entries
// without a curve are only known to be ours on the active sensor.
function migrateDisplays(settings) {
  const displays = {};
  for (const [key, entry] of Object.entries(settings?.monitorSettings || {})) {
    if (!entry || typeof entry !== 'object') continue;
    if (isValidCurve(entry.curve)) {
      displays[key] = { enabled: entry.enabled === true, curve: entry.curve };
      delete settings.monitorSettings[key];
    } else if (settings.active === 'homeAssistant' && entry.enabled === true) {
      displays[key] = { enabled: true };
    }
  }
  return displays;
}

// A normal settings message may be queued while a connection is being tested.
// Only the dedicated, verified connection flow can replace the endpoint.
function publicOptions(options, connection = options, settings) {
  const result = { ...defaultHomeAssistant };
  for (const key of Object.keys(result)) {
    if (key === 'displays') continue;
    const source = key === 'url' || key === 'entityId' ? connection : options;
    if (typeof source?.[key] === typeof result[key]) result[key] = source[key];
  }
  const saved = settings?.sensors?.homeAssistant || connection;
  const displays = options?.displays ?? saved?.displays;
  result.displays = displays === undefined && settings
    ? migrateDisplays(settings)
    : sanitizeDisplays(displays);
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
  constructor({ credentials, apply, notify, canAdjust = () => true, onRelease = () => {}, getWriteInterval = () => 500, Transport = HomeAssistantTransport }) {
    this.name = 'homeAssistant';
    this.credentials = credentials;
    this.notify = notify;
    this.canAdjust = canAdjust;
    this.onRelease = onRelease;
    this.Transport = Transport;
    // connect() applies options itself, so LightSensor must not repeat it.
    this.connectAppliesSettings = true;
    this.active = false;
    this.generation = 0;
    this.released = false;
    this.status = { state: 'disconnected', hasToken: false, currentLux: null, lastReadingAt: null, targets: {}, blocked: false };
    this.brightness = new HomeAssistantBrightness({
      apply,
      getWriteInterval,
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

  healOptions(options, settings) {
    return publicOptions(options, options, settings);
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
    this.released = false;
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

  _release() {
    if (this.released) return;
    this.released = true;
    this.onRelease();
  }

  disconnect() {
    const wasActive = this.active;
    this.active = false;
    this.suspend();
    this.brightness.stop();
    if (wasActive) this._release();
  }

  forget() {
    const hadToken = this.status.hasToken;
    this.suspend();
    this.credentials.forget();
    this._publish({ hasToken: false });
    if (hadToken) this._release();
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
          this.released = false;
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
