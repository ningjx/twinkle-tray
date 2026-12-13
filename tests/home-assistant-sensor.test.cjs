const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const {
    HomeAssistantSensor, HomeAssistantCredentials, publicOptions
} = require('../src/light-sensor/home-assistant/sensor')
const { registerIpc } = require('../src/light-sensor/home-assistant/integration')

const config = { url: 'http://ha.test:8123/', entityId: 'sensor.desk', token: 'test-only' }

async function setup(t) {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-ha-'))
    const file = path.join(folder, 'test.bin')
    // Simulate the safeStorage boundary, never use a user's credentials.
    const storage = {
        isAsyncEncryptionAvailable: async () => true,
        encryptStringAsync: async text => Buffer.from(text).reverse(),
        decryptStringAsync: async bytes => ({ result: bytes.reverse().toString() })
    }
    const credentials = new HomeAssistantCredentials(file, storage)
    const writes = [], sessions = [], updates = []
    class Transport {
        constructor(callbacks) { Object.assign(this, callbacks) }
        start(input) {
            this.input = input
            sessions.push(this)
            this.onStatus({ state: 'connecting' })
        }
        stop() {
            this.closed = true
            this.onStatus({ state: 'disconnected' })
        }
    }
    const sensor = new HomeAssistantSensor({
        credentials, Transport, notify: status => updates.push(status),
        apply: (id, brightness) => writes.push([id, brightness]),
        canAdjust: m => !m.hidden
    })
    const settings = {
        enabled: true, active: 'homeAssistant',
        sensors: { homeAssistant: publicOptions({
            transition: false, smoothingSeconds: 0,
            displays: { a: { enabled: true }, b: { enabled: false }, c: { enabled: true } }
        }) }
    }
    const save = connection => {
        settings.sensors.homeAssistant = publicOptions(settings.sensors.homeAssistant, connection)
        return settings
    }
    sensor.initialize(settings, {
        a: { id: 'A', brightness: 55 }, b: { id: 'B', brightness: 10 }, c: { id: 'C', brightness: 70, hidden: true }
    })
    t.after(() => {
        sensor.disconnect()
        fs.rmSync(file, { force: true })
        fs.rmdirSync(folder)
    })
    await sensor.connect()
    async function probe(input = config, respond = socket => socket.onLux(60)) {
        const result = sensor.testAndSave(input, save)
        await new Promise(resolve => setImmediate(resolve))
        respond(sessions.at(-1))
        return result
    }
    return { settings, sensor, save, sessions, updates, writes, probe, credentials, storage, file }
}

test('successful probe adopts one socket, only saves public options and binds the token to a single endpoint', async t => {
    const { settings, sensor, sessions, updates, writes, probe, credentials, file } = await setup(t)
    const result = await probe()
    assert.equal(result.state, 'connected')
    assert.equal(result.hasToken, true)
    assert.equal(result.currentLux, 60)
    assert.deepEqual(writes, [['A', 35]])
    assert.equal(sessions.length, 1)
    assert.ok(sensor.controls('a'))
    assert.ok(!sensor.controls('b'))
    assert.ok(!sensor.controls('c'))
    assert.equal(JSON.stringify([settings, updates, result]).includes(config.token), false)
    assert.equal(fs.readFileSync(file).includes(config.token), false)
    assert.equal(await credentials.read('ws://ha.test:8123/api/websocket'), config.token)
    assert.equal(await credentials.read('http://other.test:8123/'), '')
    const stale = publicOptions({ ...config, url: 'https://other.test/', threshold: 4, step: 8 }, settings.sensors.homeAssistant)
    assert.equal(stale.url, config.url)
    assert.equal(stale.threshold, 4)
    assert.equal(stale.step, 8)
    assert.ok(!('token' in stale))
    sensor.changeSettings({ ...settings, sensors: { homeAssistant: stale } })
    assert.equal(sessions.length, 1)
    assert.equal(sensor.forget().hasToken, false)
    assert.equal(fs.existsSync(file), false)
    assert.ok(sessions[0].closed)
    assert.ok(!sensor.controls('a'))
})

test('a failed test or storage failure leaves the previous connection and credential intact', async t => {
    const { sensor, sessions, save, probe, credentials, storage } = await setup(t)
    await probe()
    const wrong = await sensor.testAndSave({ ...config, url: 'https://other.test', token: '' }, save)
    assert.equal(wrong.error, 'token')
    assert.equal(sessions.length, 1)
    const failure = await probe({ ...config, entityId: 'sensor.wrong', token: '' }, socket => {
        assert.equal(socket.input.token, config.token)
        socket.onStatus({ state: 'unavailable', error: 'unit' })
    })
    assert.equal(failure.error, 'unit')
    assert.ok(sessions[1].closed)
    storage.isAsyncEncryptionAvailable = async () => false
    assert.equal((await sensor.testAndSave(config, save)).error, 'storage')
    assert.equal(await credentials.read(config.url), config.token)
    assert.ok(!sessions[0].closed)
    sessions[0].onLux(100)
    assert.equal(sensor.status.currentLux, 100)
})

test('only readings on the current connection carry a local receive time', async t => {
    let time = 10000
    t.mock.method(Date, 'now', () => time)
    const { sensor, sessions, probe } = await setup(t)
    assert.equal(sensor.status.lastReadingAt, null)
    assert.equal((await probe()).lastReadingAt, 10000)
    time += 1000
    sessions[0].onLux(0)
    assert.equal(sensor.status.lastReadingAt, 11000)
    sessions[0].onStatus({ state: 'unavailable', error: 'data' })
    assert.equal(sensor.status.lastReadingAt, null)
    time += 1000
    await probe({ ...config, entityId: 'sensor.other' })
    assert.equal(sensor.status.lastReadingAt, 12000)
    sensor.suspend()
    assert.equal(sensor.status.lastReadingAt, null)
})

test('only the settings main frame can resume a current display without reconnecting or persisting changes', async t => {
    const { sensor, probe, sessions, settings } = await setup(t)
    await probe()
    sensor.pauseManual('A')
    const paused = sensor.status
    const saved = structuredClone(settings)
    const handlers = {}
    const sender = { mainFrame: {} }
    registerIpc({
        ipcMain: { handle: (name, callback) => { handlers[name] = callback } },
        sensor,
        getSettingsWindow: () => ({ webContents: sender }),
        getSettings: () => settings,
        writeSettings: () => { throw new Error('unexpected write') },
        sendToAllWindows: () => {}
    })
    const resume = handlers['ha-resume-display']
    const event = { sender, senderFrame: sender.mainFrame }
    assert.equal(resume({ ...event, senderFrame: {} }, 'a'), null)
    assert.equal(resume({ ...event, sender: {} }, 'a'), null)
    assert.equal(resume(event, 'b'), paused)
    assert.equal(resume(event, 'c'), paused)
    assert.ok(paused.targets.a.pausedUntil > 0)
    assert.equal(resume(event, 'a').targets.a.pausedUntil, 0)
    assert.deepEqual(settings, saved)
    assert.equal(sessions.length, 1)
    assert.ok(!sessions[0].closed)
})

test('suspension cancels a pending test and resumes with fresh data, respecting manual and profile holds', async t => {
    const { sensor, sessions, probe, writes } = await setup(t)
    sensor.setBlocked(true)
    await probe()
    assert.deepEqual(writes, [])
    sensor.setBlocked(false)
    assert.deepEqual(writes, [['A', 35]])
    sensor.pauseManual('A')
    const cancelled = await probe({ ...config, entityId: 'sensor.other' }, () => sensor.suspend())
    assert.equal(cancelled.state, 'invalid')
    assert.ok(sessions.every(s => s.closed))
    assert.equal(sensor.status.currentLux, null)
    assert.ok(sensor.controls('a'))
    await sensor.reconnect()
    const fresh = sessions.at(-1)
    assert.deepEqual(fresh.input, config)
    fresh.onLux(300)
    assert.equal(sensor.status.targets.a.brightness, 65)
    assert.ok(sensor.status.targets.a.pausedUntil > Date.now())
    fresh.onStatus({ state: 'retrying', error: 'network' })
    assert.equal(sensor.status.currentLux, null)
    assert.deepEqual(sensor.status.targets, {})
    assert.equal(writes.length, 1)
    sensor.disconnect()
    assert.ok(!sensor.controls('a'))
})

test('disabling during credential decryption prevents a late connection', async t => {
    const { sensor, credentials, sessions, probe } = await setup(t)
    await probe()
    let resolveRead
    credentials.read = () => new Promise(resolve => { resolveRead = resolve })
    const reconnect = sensor.reconnect()
    sensor.disconnect()
    resolveRead(config.token)
    await reconnect
    assert.equal(sensor.status.state, 'disconnected')
    assert.equal(sessions.length, 1)
    assert.ok(sessions[0].closed)
})

test('legacy display settings migrate to their own section and never overwrite saved displays', () => {
    const curve = [{ lux: 0, brightness: 10 }, { lux: 1000, brightness: 100 }]
    const legacy = {
        active: 'homeAssistant',
        monitorSettings: {
            a: { enabled: true, minLux: 5, maxLux: 250, curve },
            b: { enabled: true, minLux: 5, maxLux: 250 },
            c: { enabled: false }
        }
    }
    assert.deepEqual(publicOptions(undefined, undefined, legacy).displays, {
        a: { enabled: true, curve },
        b: { enabled: true }
    })
    // The migrated curve leaves the shared section so other sensors do not inherit it.
    assert.equal(legacy.monitorSettings.a, undefined)
    // Once a section exists - even empty - it is authoritative.
    assert.deepEqual(publicOptions({ displays: {} }, undefined, legacy).displays, {})
    assert.deepEqual(publicOptions({ displays: { a: { enabled: 'yes', curve: 'bad' } } }).displays,
        { a: { enabled: false } })
})

test('disabling or removing the token frees displays exactly once', async () => {
    const released = []
    const sensor = new HomeAssistantSensor({
        credentials: { read: async () => 'test-only', forget() {} },
        Transport: class {
            constructor(callbacks) { Object.assign(this, callbacks) }
            start() { this.onStatus({ state: 'connected' }); this.onLux(40) }
            stop() {}
        },
        notify() {}, apply() {}, onRelease: () => released.push(true)
    })
    sensor.initialize({ enabled: true, active: 'homeAssistant', sensors: { homeAssistant: publicOptions({
        url: 'http://ha.test:8123', entityId: 'sensor.desk', transition: false
    }) } }, {})
    await sensor.connect()
    assert.equal(sensor.status.hasToken, true)
    assert.deepEqual(released, [])
    sensor.disconnect()
    assert.deepEqual(released, [true])
    await sensor.connect()
    sensor.forget()
    assert.deepEqual(released, [true, true])
    sensor.disconnect()
    assert.deepEqual(released, [true, true])
})

// Exercise the actual schedule and policy functions without starting Electron
// or touching a physical display. The manual and idle paths share the fade.
test('schedules skip HA displays in all three modes, but idle dimming can still affect them', async t => {
    const { sensor, probe } = await setup(t)
    await probe()
    const source = fs.readFileSync(path.join(__dirname, '../src/electron.js'), 'utf8')
    const names = ['transitionBrightness', 'transitionlessBrightness', 'applyAnimatedBrightness', 'syncHomeAssistantPolicy']
    const ast = require('@babel/parser').parse(source, { sourceType: 'script', allowReturnOutsideFunction: true })
    const functions = ast.program.body.filter(n => n.type === 'FunctionDeclaration' && names.includes(n.id.name))
    const updates = []
    const main = {
        homeAssistant: sensor, settings: { updateInterval: 500, disableOnLockScreen: true },
        monitors: { a: { id: 'A', brightness: 40 }, b: { id: 'B', brightness: 50 } },
        updateBrightness(id) { updates.push(id) }, sendToAllWindows() {},
        setInterval: callback => callback, clearInterval() {}, currentTransition: null,
        recentlyWokeUp: false, isWindowsUserIdle: false, isAppQuitting: false, userIdleDimmed: false,
        monitorsThreadReady: true, resumeRecoveryInProgress: false, screenLocked: false,
        displaysMayBeIdleBlocks: [], currentProfile: null
    }
    vm.runInNewContext(functions.map(n => source.slice(n.start, n.end)).join('\n'), main)
    main.transitionlessBrightness(10)
    main.applyAnimatedBrightness(20)
    main.transitionBrightness(30, {}, 1, true)
    main.currentTransition()
    assert.deepEqual(updates, ['B', 'B', 'B'])
    for (const key of ['userIdleDimmed', 'isWindowsUserIdle', 'recentlyWokeUp', 'resumeRecoveryInProgress']) {
        main[key] = true
        main.syncHomeAssistantPolicy()
        assert.ok(sensor.status.blocked)
        main[key] = false
        main.syncHomeAssistantPolicy()
        assert.ok(!sensor.status.blocked)
    }
    main.currentProfile = { setBrightness: true }
    main.syncHomeAssistantPolicy()
    assert.ok(sensor.status.blocked)
    main.transitionBrightness(0)
    main.currentTransition()
    assert.deepEqual(updates.slice(-2), ['A', 'B'])
    sensor.forget()
    main.transitionlessBrightness(50)
    assert.deepEqual(updates.slice(-2), ['A', 'B'])
})
