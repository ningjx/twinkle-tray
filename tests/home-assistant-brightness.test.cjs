const test = require('node:test')
const assert = require('node:assert/strict')
const {
    HomeAssistantBrightness, DEFAULT_CURVE, getBrightnessFromLux, isValidCurve
} = require('../src/light-sensor/home-assistant/brightness')

const linear = [{ lux: 0, brightness: 0 }, { lux: 100, brightness: 100 }]
const second = [{ lux: 250, brightness: 10 }, { lux: 350, brightness: 90 }]

// A deterministic clock with at most one pending tick. Deliberately do not
// reflect commanded brightness in the monitor to exercise delayed readback.
function setup(options = {}, displaySettings = { A: { enabled: true, curve: linear } }) {
    let time = 1000
    let timer = null
    let writeInterval = 500
    const writes = []
    const reports = []
    const settings = {
        enabled: true,
        active: 'homeAssistant',
        sensors: { homeAssistant: { smoothingSeconds: 0, transition: false, displays: displaySettings, ...options } }
    }
    const monitors = {
        A: { key: 'A', id: 'one', brightness: 20 },
        B: { key: 'B', id: 'two', brightness: 30 }
    }
    const controller = new HomeAssistantBrightness({
        now: () => time,
        setTimer(callback, delay) {
            assert.equal(timer, null)
            assert.ok(delay > 0)
            timer = { callback, due: time + delay }
            return timer
        },
        clearTimer(handle) {
            if (handle === timer) timer = null
        },
        getWriteInterval: () => writeInterval,
        apply: (id, level) => writes.push([time, id, level]),
        onTargets: targets => reports.push(targets)
    })
    function tick(ms) {
        const end = time + ms
        while (timer && timer.due <= end) {
            time = timer.due
            const { callback } = timer
            timer = null
            callback()
        }
        time = end
    }
    controller.setMonitors(monitors)
    controller.configure(settings)
    return {
        controller, settings, monitors, tick, writes, reports,
        setWriteInterval: value => { writeInterval = value },
        idle: () => timer === null
    }
}

test('interpolate in log-lux between arbitrary points, clamp at endpoints and round the output only', () => {
    assert.equal(getBrightnessFromLux(60), 35)
    for (const point of DEFAULT_CURVE) assert.equal(getBrightnessFromLux(point.lux), point.brightness)
    assert.equal(getBrightnessFromLux(0, second), 10)
    assert.equal(getBrightnessFromLux(300, second), 53)
    assert.equal(getBrightnessFromLux(1000000, second), 90)
    assert.equal(getBrightnessFromLux(1.25, [{ lux: 1, brightness: 0.5 }, { lux: 1.5, brightness: 2.5 }]), 2)
    // Interpolated in log space, not in lux: the displayed curve is straight.
    assert.equal(getBrightnessFromLux(10, linear), 52)
    assert.equal(getBrightnessFromLux(1, linear), 15)
})

test('invalid readings and malformed curves cannot produce hardware writes', () => {
    for (const lux of [null, false, '', '5', 'unavailable', -1, NaN, Infinity, 1000001]) {
        assert.equal(getBrightnessFromLux(lux), null)
    }
    for (const curve of [
        null, [], [linear[0]], [linear[0], null], [linear[1], linear[0]], [linear[0], linear[0]],
        [linear[0], { lux: 55, brightness: 101 }], [linear[0], { lux: Infinity, brightness: 50 }],
        Array.from({ length: 21 }, (_, lux) => ({ lux, brightness: 50 }))
    ]) {
        assert.equal(isValidCurve(curve), false)
        assert.equal(getBrightnessFromLux(50, curve), null)
        const { controller, writes, idle } = setup({}, { A: { enabled: true, curve } })
        controller.setLux(50)
        assert.deepEqual(writes, [])
        assert.ok(idle())
    }
})

test('deduplicate after each curve, including changes above the legacy 250 lx maximum', () => {
    const { controller, tick, writes, reports } = setup({}, {
        A: { enabled: true, curve: linear }, B: { enabled: true, curve: second }
    })
    controller.setLux(300)
    tick(500)
    controller.setLux(301)
    controller.setLux(300)
    assert.equal(reports.length, 1)
    controller.setLux(310)
    assert.deepEqual(writes, [[1000, 'one', 100], [1000, 'two', 53], [1500, 'two', 61]])
    assert.deepEqual(reports.at(-1), { A: { brightness: 100, pausedUntil: 0 }, B: { brightness: 61, pausedUntil: 0 } })
})

test('coalesce a burst to the most recent value and cancel obsolete writes', () => {
    const { controller, writes, tick, idle } = setup()
    controller.setLux(30)
    for (let value = 31; value <= 46; value++) {
        tick(30)
        controller.setLux(value)
    }
    assert.deepEqual(writes, [[1000, 'one', 74]])
    tick(20)
    assert.deepEqual(writes.at(-1), [1500, 'one', 82])
    controller.setLux(90)
    controller.setLux(46)
    tick(500)
    assert.deepEqual(writes.at(-1), [2000, 'one', 83])
    assert.ok(idle())
})

test('smoothing rejects brief noise and converges without requiring additional HA events', () => {
    const { controller, writes, tick, idle } = setup({ smoothingSeconds: 2 })
    controller.setLux(20)
    controller.setLux(25)
    tick(100)
    controller.setLux(20)
    tick(2100)
    // Only the initial settle writes; the filtered value never deviates enough to move past it.
    assert.deepEqual(writes, [[1000, 'one', 66]])
    controller.setLux(60)
    tick(500)
    controller.setLux(60)
    tick(1500)
    assert.deepEqual(writes.slice(1), [[3700, 'one', 74], [4200, 'one', 80], [4700, 'one', 85], [5200, 'one', 89]])
    assert.ok(idle())
})

test('changing the smoothing duration never replays an old change', () => {
    const { controller, settings, writes, tick, idle } = setup()
    controller.setLux(20)
    controller.setLux(90)
    tick(1000)
    settings.sensors.homeAssistant.smoothingSeconds = 10
    controller.configure(settings)
    assert.ok(idle())
    assert.deepEqual(writes, [[1000, 'one', 66], [1500, 'one', 98]])
})

test('gradual changes step by the configured size at the display update rate and retarget mid-ramp', () => {
    const { controller, monitors, tick, writes, idle, setWriteInterval } = setup(
        { transition: true, step: 10 }, { A: { enabled: true, curve: linear } })
    monitors.A.brightness = 0
    setWriteInterval(250)
    controller.setLux(50)
    tick(250)
    tick(250)
    controller.setLux(10)
    tick(750)
    assert.deepEqual(writes, [
        [1000, 'one', 10], [1250, 'one', 20], [1500, 'one', 30],
        [1750, 'one', 40], [2000, 'one', 50], [2250, 'one', 52]
    ])
    assert.ok(idle())
})

test('the step is ignored without gradual changes and falls back to five when invalid', () => {
    const jump = setup({ transition: false, step: 10 })
    jump.monitors.A.brightness = 0
    jump.controller.setLux(50)
    assert.deepEqual(jump.writes, [[1000, 'one', 85]])

    const fallback = setup({ transition: true, step: 0 })
    fallback.monitors.A.brightness = 0
    fallback.controller.setLux(50)
    fallback.tick(500)
    assert.deepEqual(fallback.writes, [[1000, 'one', 5], [1500, 'one', 10]])
})

test('manual override affects one screen, renews on interaction and resumes from its new level', () => {
    const { controller, monitors, tick, writes, reports, idle } = setup({ transition: true, manualPauseMinutes: 1 }, {
        A: { enabled: true, curve: linear }, B: { enabled: true, curve: linear }
    })
    controller.setLux(40)
    controller.pauseManual('one')
    monitors.A.brightness = 60
    tick(1000)
    controller.pauseManual('one')
    controller.setLux(50)
    tick(59999)
    assert.deepEqual(writes.filter(w => w[1] === 'one'), [[1000, 'one', 25]])
    assert.deepEqual(writes.at(-1), [6000, 'two', 85])
    assert.deepEqual(reports.at(-1).A, { brightness: 85, pausedUntil: 62000 })
    tick(501)
    assert.deepEqual(writes.slice(-2), [[62000, 'one', 65], [62500, 'one', 70]])
    assert.equal(reports.at(-1).A.pausedUntil, 0)
    tick(2000)
    assert.deepEqual(writes.at(-1), [64000, 'one', 85])
    assert.ok(idle())
})

test('manual hold survives unavailable data and can be disabled without a new lux reading', () => {
    const { controller, monitors, settings, tick, writes, reports, idle } = setup()
    controller.setLux(20)
    controller.pauseManual()
    monitors.A.brightness = 80
    controller.setLux(null)
    assert.ok(idle())
    tick(1000)
    controller.setLux(55)
    assert.deepEqual(writes, [[1000, 'one', 66]])
    assert.equal(reports.at(-1).A.pausedUntil, 301000)
    settings.sensors.homeAssistant.manualPauseMinutes = 0
    controller.configure(settings)
    assert.deepEqual(writes, [[1000, 'one', 66], [2000, 'one', 87]])
    assert.ok(idle())
})

test('resume one display by key without waiting for another sample or bypassing the write interval', () => {
    const { controller, tick, writes, reports, idle } = setup({}, {
        A: { enabled: true, curve: linear }, B: { enabled: true, curve: linear }
    })
    controller.pauseManual()
    controller.setLux(45)
    controller.resumeDisplay('one') // Hardware IDs are not display keys.
    controller.resumeDisplay()
    assert.equal(reports.at(-1).A.pausedUntil, 301000)
    controller.resumeDisplay('A')
    assert.equal(reports.at(-1).A.pausedUntil, 0)
    assert.equal(reports.at(-1).B.pausedUntil, 301000)
    tick(499)
    assert.deepEqual(writes, [])
    tick(1)
    assert.deepEqual(writes, [[1500, 'one', 83]])
    tick(500)
    controller.resumeDisplay('A')
    controller.resumeDisplay('B')
    assert.deepEqual(writes, [[1500, 'one', 83], [2000, 'two', 83]])
    assert.ok(idle())
})

test('resume keeps global holds and waits for a valid reading before fading from the manual level', () => {
    const { controller, monitors, writes, tick, idle } = setup({ transition: true })
    controller.setBlocked(true)
    controller.pauseManual('one')
    controller.setLux(35)
    tick(500)
    controller.resumeDisplay('A')
    assert.ok(idle())
    assert.deepEqual(writes, [])
    controller.setLux(null)
    controller.setBlocked(false)
    controller.pauseManual('one')
    monitors.A.brightness = 45
    tick(500)
    controller.resumeDisplay('A')
    assert.ok(idle())
    assert.deepEqual(writes, [])
    controller.setLux(35)
    tick(500)
    assert.deepEqual(writes, [[2000, 'one', 50], [2500, 'one', 55]])
    tick(3000)
    assert.deepEqual(writes.at(-1), [5000, 'one', 78])
    assert.ok(idle())
})

test('disconnect and policy holds immediately cancel transitions, then resume from the current level', () => {
    const { controller, monitors, tick, writes, reports, idle } = setup({ transition: true })
    controller.setLux(95)
    controller.setLux(null)
    assert.ok(idle())
    assert.deepEqual(reports.at(-1), {})
    tick(1000)
    controller.setBlocked(true)
    controller.setLux(25)
    controller.setLux(30)
    monitors.A.brightness = 40
    tick(30000)
    assert.ok(idle())
    assert.deepEqual(writes, [[1000, 'one', 25]])
    controller.setBlocked(false)
    tick(500)
    assert.deepEqual(writes.slice(-2), [[32000, 'one', 45], [32500, 'one', 50]])
    tick(3000)
    assert.deepEqual(writes.at(-1), [35000, 'one', 74])
    assert.ok(idle())
})

test('refresh retains progress but hotplug, removal and curve edits re-evaluate the latest reading', () => {
    const { controller, monitors, settings, tick, writes, idle } = setup({ transition: true })
    controller.setMonitors({})
    controller.setLux(35)
    controller.setMonitors(monitors)
    controller.setMonitors({ A: { ...monitors.A } })
    tick(500)
    assert.deepEqual(writes, [[1000, 'one', 25], [1500, 'one', 30]])
    controller.setMonitors({})
    assert.ok(idle())
    controller.setMonitors({ A: { ...monitors.A, id: 'replacement', brightness: 34 } })
    assert.deepEqual(writes.at(-1), [1500, 'replacement', 39])
    settings.sensors.homeAssistant.displays.A.curve = [{ lux: 0, brightness: 36 }, { lux: 100, brightness: 36 }]
    controller.configure(settings)
    tick(500)
    assert.deepEqual(writes.at(-1), [2000, 'replacement', 36])
    settings.sensors.homeAssistant.displays.A.enabled = false
    controller.configure(settings)
    controller.setLux(100)
    assert.ok(idle())
    assert.equal(writes.length, 4)
})

test('switching away or stopping cancels pending work and drops late readings', () => {
    const { controller, settings, writes, tick, idle } = setup({ transition: true })
    controller.setLux(80)
    controller.configure({ ...settings, active: 'windows' })
    assert.ok(idle())
    controller.setLux(99)
    tick(1000)
    controller.configure(settings)
    assert.equal(writes.length, 1)
    controller.setLux(60)
    controller.stop()
    controller.stop()
    controller.setLux(30)
    tick(1000000)
    assert.ok(idle())
    assert.equal(writes.length, 2)
})
