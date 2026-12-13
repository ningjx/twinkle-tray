const test = require('node:test')
const assert = require('node:assert/strict')
const {
    HomeAssistantTransport, getWebSocketUrl, validateConfig
} = require('../src/light-sensor/sensors/home-assistant-transport')

const entityId = 'sensor.desk_illuminance'
const settings = { url: 'http://ha.test:8123/', entityId, token: 'dummy-token' }
const endpoint = 'ws://ha.test:8123/api/websocket'

function setup(t) {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const sockets = [], lux = [], statuses = []
    class FakeSocket {
        constructor(url) {
            this.url = url
            this.sent = []
            sockets.push(this)
        }
        close() { this.closed = true }
        send(text) { this.sent.push(JSON.parse(text)) }
        receive(message) { this.onmessage({ data: JSON.stringify(message) }) }
        auth() {
            this.receive({ type: 'auth_required' })
            this.receive({ type: 'auth_ok' })
        }
        subscribe() {
            this.auth()
            this.receive({ id: 1, type: 'result', success: true, result: null })
        }
        event(event) { this.receive({ id: 1, type: 'event', event }) }
        snapshot(s, unit = 'lx') {
            this.event({ a: { [entityId]: { s, a: { unit_of_measurement: unit } } } })
        }
        change(plus, removed = []) {
            this.event({ c: { [entityId]: { '+': plus, '-': { a: removed } } } })
        }
    }
    const client = new HomeAssistantTransport({
        WebSocket: FakeSocket,
        onLux: value => lux.push(value),
        onStatus: status => statuses.push(status)
    })
    t.after(() => client.stop())
    client.start(settings)
    return { client, sockets, lux, statuses, socket: sockets[0], last: () => statuses.at(-1) }
}

test('accepts HA base URLs and full WebSocket endpoints, preserving the reverse proxy path', () => {
    assert.equal(getWebSocketUrl(settings.url), endpoint)
    assert.equal(getWebSocketUrl(endpoint + '/'), endpoint)
    assert.equal(getWebSocketUrl(' https://HA.test/ha/ '), 'wss://ha.test/ha/api/websocket')
    assert.equal(getWebSocketUrl('wss://[::1]:8443'), 'wss://[::1]:8443/api/websocket')
    assert.equal(validateConfig(settings), null)
    for (const url of ['', null, 'ha.test:8123', 'file:///ha', 'http:/host', 'http:///',
        'ws://host/path?token=abc', 'https://user:pw@host', 'ws://host#url',
        'ws://host:0', 'ws://ho st', 'ws://host\\path']) {
        assert.equal(validateConfig({ ...settings, url }), 'url')
    }
    for (const entityId of ['', 'sensor.', 'sensor.*', 'sensor.a,sensor.b', 'light.desk', 'sensor.a b']) {
        assert.equal(validateConfig({ ...settings, entityId }), 'entity')
    }
    for (const token of [undefined, '', 123, '  ', 'abc\nxyz']) {
        assert.equal(validateConfig({ ...settings, token }), 'token')
    }
})

test('sends credentials only after the challenge, then subscribes to one sensor', t => {
    const { socket, statuses, lux } = setup(t)
    assert.equal(socket.url, endpoint)
    socket.receive({ type: 'auth_ok' })
    socket.snapshot(22)
    assert.deepEqual(socket.sent, [])
    socket.subscribe()
    socket.receive({ type: 'auth_required' })
    assert.deepEqual(socket.sent, [
        { type: 'auth', access_token: settings.token },
        { id: 1, type: 'subscribe_entities', entity_ids: [entityId] }
    ])
    socket.receive({ id: 2, type: 'event', event: { a: {} } })
    socket.snapshot('60.50')
    socket.event({ c: { 'sensor.other': { '+': { s: '500' } } } })
    socket.change({ a: { friendly_name: 'Desk' } })
    socket.change({ s: '62', lc: 123 })
    socket.change({ s: 0 })
    assert.deepEqual(lux, [60.5, 62, 0])
    assert.deepEqual(statuses, [{ state: 'connecting' }, { state: 'connected' }])
})

test('does not send a token to a different endpoint or reuse a socket after invalid config', t => {
    const { socket, sockets, last, client } = setup(t)
    socket.url = 'ws://other.test/api/websocket'
    socket.receive({ type: 'auth_required' })
    assert.deepEqual(socket.sent, [])
    assert.deepEqual(last(), { state: 'invalid', error: 'url' })
    client.start({ ...settings, token: '' })
    assert.deepEqual(last(), { state: 'invalid', error: 'token' })
    assert.equal(sockets.length, 1)
    assert.equal(socket.closed, true)
})

test('invalid readings, unavailable states and unit changes never become false lux values', t => {
    const { socket, last, lux } = setup(t)
    socket.subscribe()
    socket.snapshot('30', '°C')
    assert.deepEqual(last(), { state: 'unavailable', error: 'unit' })
    socket.change({ a: { unit_of_measurement: 'Lux' }, s: '22' })
    for (const s of [null, false, [], '', '  ', '36lx', '-1', 1000001, '1e400', '0x10', 'NaN', 'Infinity']) {
        socket.change({ s })
        assert.deepEqual(last(), { state: 'unavailable', error: 'data' })
    }
    for (const s of ['unknown', 'unavailable']) {
        socket.change({ s })
        assert.deepEqual(last(), { state: 'unavailable', error: 'unavailable' })
    }
    socket.change({ s: '12' })
    socket.change({}, ['unit_of_measurement'])
    socket.change({ s: '4.5' })
    assert.deepEqual(last(), { state: 'unavailable', error: 'unit' })
    socket.change({ a: { unit_of_measurement: 'lx' } })
    assert.deepEqual(last(), { state: 'connected' })
    assert.deepEqual(lux, [22, 12, 4.5])
})

test('an absent or removed entity can return with a new complete state', t => {
    const { socket, last, lux } = setup(t)
    socket.subscribe()
    socket.event({ a: {} })
    assert.deepEqual(last(), { state: 'unavailable', error: 'missing' })
    socket.snapshot(32)
    socket.event({ r: [entityId] })
    assert.deepEqual(last(), { state: 'unavailable', error: 'missing' })
    socket.change({ s: '200' })
    socket.snapshot('3.1e1')
    assert.deepEqual(lux, [32, 31])
})

test('auth and subscription errors never leak server messages or trigger repeated retries', t => {
    const { client, socket, sockets, last, statuses } = setup(t)
    socket.receive({ type: 'auth_required' })
    socket.receive({ type: 'auth_invalid', message: settings.token })
    assert.deepEqual(last(), { state: 'invalid', error: 'auth' })
    t.mock.timers.tick(120000)
    assert.equal(sockets.length, 1)
    client.start(settings)
    sockets[1].auth()
    sockets[1].receive({ id: 1, type: 'result', success: false, error: { message: settings.token } })
    assert.deepEqual(last(), { state: 'invalid', error: 'subscription' })
    assert.equal(JSON.stringify(statuses).includes(settings.token), false)
    t.mock.timers.tick(120000)
    assert.equal(sockets.length, 2)
})

test('timeout and network errors back off, resubscribe, reject stale callbacks and stop cleanly', t => {
    const { client, socket, sockets, last, lux } = setup(t)
    t.mock.timers.tick(10000)
    assert.deepEqual(last(), { state: 'retrying', error: 'timeout' })
    t.mock.timers.tick(1000)
    sockets[1].onerror()
    assert.deepEqual(last(), { state: 'retrying', error: 'network' })
    t.mock.timers.tick(1999)
    assert.equal(sockets.length, 2)
    t.mock.timers.tick(1)
    const active = sockets[2]
    active.subscribe()
    active.snapshot(9)
    const lateClose = active.onclose
    const lateMessage = active.onmessage
    active.onclose()
    t.mock.timers.tick(1000)
    assert.equal(sockets.length, 4)
    sockets[3].subscribe()
    sockets[3].snapshot(10)
    lateClose()
    lateMessage({ data: JSON.stringify({ type: 'event', id: 1, event: { r: [entityId] } }) })
    assert.deepEqual(last(), { state: 'connected' })
    assert.deepEqual(lux, [9, 10])
    client.stop()
    client.stop()
    t.mock.timers.tick(120000)
    assert.deepEqual(last(), { state: 'disconnected' })
    assert.equal(sockets.length, 4)
    assert.ok(sockets.every(s => s.closed))
    assert.equal(socket.sent.length, 0)
})

test('quiet sensors stay connected with pongs, a missing heartbeat triggers recovery', t => {
    const { socket, last, client, sockets } = setup(t)
    socket.subscribe()
    socket.snapshot(10)
    t.mock.timers.tick(30000)
    assert.deepEqual(socket.sent.at(-1), { id: 2, type: 'ping' })
    socket.receive({ type: 'pong', id: 2 })
    t.mock.timers.tick(30000)
    assert.deepEqual(socket.sent.at(-1), { id: 3, type: 'ping' })
    socket.receive({ type: 'pong', id: 2 })
    t.mock.timers.tick(10000)
    assert.deepEqual(last(), { state: 'retrying', error: 'timeout' })
    client.stop()
    t.mock.timers.tick(120000)
    assert.equal(sockets.length, 1)
})
