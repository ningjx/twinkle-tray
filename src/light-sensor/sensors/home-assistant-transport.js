const { isValidLux } = require('../home-assistant-brightness');

// The endpoint is also the key used to bind saved credentials to one HA instance.
function getWebSocketUrl(url) {
  if (typeof url !== 'string') return null;
  const value = url.trim();
  if (!/^(?:https?|wss?):\/\/[^/]/i.test(value) || /[\s\\?#@\x00-\x1f]/.test(value)) return null;
  try {
    const endpoint = new URL(value);
    if (!endpoint.hostname || endpoint.port === '0' || endpoint.username || endpoint.password) return null;
    endpoint.protocol = ['https:', 'wss:'].includes(endpoint.protocol) ? 'wss:' : 'ws:';
    const path = endpoint.pathname.replace(/\/+$/, '');
    endpoint.pathname = path.endsWith('/api/websocket') ? path : path + '/api/websocket';
    return endpoint.href;
  } catch {
    return null;
  }
}

function validateConfig({ url, entityId, token } = {}) {
  if (!getWebSocketUrl(url)) return 'url';
  if (typeof entityId !== 'string' || entityId.length > 255 ||
      !/^sensor\.[a-z0-9]+(?:_[a-z0-9]+)*$/.test(entityId)) return 'entity';
  if (typeof token !== 'string' || !token.trim() || /\s/.test(token.trim())) return 'token';
  return null;
}

// HA sends an initial compressed state, then only the changed fields. Keep
// the unit across state-only updates and ignore unrelated attribute changes.
// https://developers.home-assistant.io/docs/api/websocket/#subscribe-to-entities
function readEntity(event, id, previous) {
  if (Array.isArray(event.r) && event.r.includes(id)) return null;
  const added = event.a?.[id];
  if (added) return { value: added.s, unit: added.a?.unit_of_measurement };
  const change = event.c?.[id];
  if (!previous || !change) return previous;
  const plus = change['+'] || {};
  const removed = change['-']?.a;
  let { value, unit } = previous;
  if (Object.hasOwn(plus, 's')) value = plus.s;
  if (Object.hasOwn(plus.a || {}, 'unit_of_measurement')) unit = plus.a.unit_of_measurement;
  if (Array.isArray(removed) && removed.includes('unit_of_measurement')) unit = undefined;
  if (value === previous.value && unit === previous.unit) return previous;
  return { value, unit };
}

function readLux(entity) {
  if (!entity) return { error: 'missing' };
  const { value, unit } = entity;
  if (value === 'unknown' || value === 'unavailable') return { error: 'unavailable' };
  if (typeof unit !== 'string' || !/^(lx|lux)$/i.test(unit.trim())) return { error: 'unit' };
  // Never coerce e.g. null, false or an empty string to a dark-room reading.
  if (typeof value !== 'number' && (typeof value !== 'string' ||
      !/^\+?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim()))) return { error: 'data' };
  const lux = Number(value);
  return isValidLux(lux) ? { lux } : { error: 'data' };
}

class HomeAssistantTransport {
  constructor({ onLux, onStatus, WebSocket = globalThis.WebSocket, timeoutMs = 10000, heartbeatMs = 30000 }) {
    this.onLux = onLux;
    this.onStatus = onStatus;
    this.WebSocket = WebSocket;
    this.timeoutMs = timeoutMs;
    this.heartbeatMs = heartbeatMs;
    this.socket = null;
    this.timer = null;
    this.state = 'disconnected';
  }

  start(settings) {
    this._close();
    const error = validateConfig(settings);
    if (error) return this._status('invalid', error);
    this.retryMs = 1000;
    this._connect({
      endpoint: getWebSocketUrl(settings.url),
      entityId: settings.entityId,
      token: settings.token.trim()
    });
  }

  stop() {
    this._close();
    this._status('disconnected');
  }

  _status(state, error) {
    if (this.state === state && this.error === error) return;
    this.state = state;
    this.error = error;
    this.onStatus(error ? { state, error } : { state });
  }

  _close() {
    clearTimeout(this.timer);
    this.timer = null;
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      socket.onmessage = socket.onerror = socket.onclose = null;
      socket.close();
    }
  }

  // One timer covers handshake, heartbeat, pong deadline or reconnect.
  _schedule(fn, delay) {
    clearTimeout(this.timer);
    this.timer = setTimeout(fn, delay);
  }

  _retry(config, error) {
    this._close();
    this._schedule(() => this._connect(config), this.retryMs);
    this.retryMs = Math.min(60000, this.retryMs * 2);
    this._status('retrying', error);
  }

  _connect(config) {
    let socket;
    try {
      // Native WebSocket rejects redirects. Do not put the token in the URL.
      socket = this.socket = new this.WebSocket(config.endpoint);
    } catch {
      return this._retry(config, 'network');
    }

    let phase = 'auth_required';
    let entity;
    let pingId = 1;
    let waitingForPong = false;
    const fail = error => {
      if (this.socket === socket) this._retry(config, error);
    };
    const reject = error => {
      // Retrying rejected credentials can cause HA to ban the client.
      this._close();
      this._status('invalid', error);
    };
    const send = message => {
      try {
        socket.send(JSON.stringify(message));
      } catch {
        fail('network');
      }
    };
    const deadline = () => this._schedule(() => fail('timeout'), this.timeoutMs);
    const heartbeat = () => this._schedule(() => {
      waitingForPong = true;
      deadline();
      send({ id: ++pingId, type: 'ping' });
    }, this.heartbeatMs);

    socket.onclose = socket.onerror = () => fail('network');
    socket.onmessage = ({ data }) => {
      if (this.socket !== socket) return;
      let message;
      try {
        message = JSON.parse(data);
      } catch {
        return fail('data');
      }
      if (!message || typeof message.type !== 'string') return fail('data');
      const { type, id, event } = message;
      if (type === 'auth_invalid') return reject('auth');
      if (phase === 'auth_required' && type === 'auth_required') {
        if (socket.url !== config.endpoint) return reject('url');
        phase = 'auth_ok';
        return send({ type: 'auth', access_token: config.token });
      }
      if (phase === 'auth_ok' && type === 'auth_ok') {
        phase = 'result';
        return send({ id: 1, type: 'subscribe_entities', entity_ids: [config.entityId] });
      }
      if (type === 'pong' && waitingForPong && id === pingId) {
        waitingForPong = false;
        return heartbeat();
      }
      if (id !== 1) return;
      if (phase === 'result' && type === 'result') {
        if (message.success !== true) return reject('subscription');
        phase = 'snapshot';
        return;
      }
      if (type !== 'event' || !event || (phase !== 'snapshot' && phase !== 'active')) return;
      if (phase === 'snapshot') {
        if (!event.a) return fail('data');
        phase = 'active';
        this.retryMs = 1000;
        heartbeat();
      }
      const next = readEntity(event, config.entityId, entity);
      if (next === entity && entity !== undefined) return;
      entity = next ?? null;
      const { error, lux } = readLux(entity);
      if (error) return this._status('unavailable', error);
      this._status('connected');
      if (this.socket === socket) this.onLux(lux);
    };
    deadline();
    this._status('connecting');
  }
}

module.exports = { HomeAssistantTransport, getWebSocketUrl, validateConfig };
