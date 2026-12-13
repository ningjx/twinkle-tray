// Shared by the main process and the settings window's curve preview.
const DEFAULT_CURVE = [
  { lux: 0, brightness: 10 },
  { lux: 10, brightness: 15 },
  { lux: 30, brightness: 25 },
  { lux: 60, brightness: 35 },
  { lux: 100, brightness: 45 },
  { lux: 300, brightness: 65 },
  { lux: 600, brightness: 85 },
  { lux: 1000, brightness: 100 }
];

const WRITE_INTERVAL = 500;
const TRANSITION_STEP = 5;
const MAX_STEP = 100;

function inRange(value, max) {
  return Number.isFinite(value) && value >= 0 && value <= max;
}

function isValidLux(value) {
  return inRange(value, 1000000);
}

function isValidCurve(curve) {
  if (!Array.isArray(curve) || curve.length < 2 || curve.length > 20) return false;
  let previousLux = -1;
  for (const point of curve) {
    if (!isValidLux(point?.lux) || !inRange(point.brightness, 100) || point.lux <= previousLux) return false;
    previousLux = point.lux;
  }
  return true;
}

function getBrightnessFromLux(lux, curve = DEFAULT_CURVE) {
  if (!isValidLux(lux) || !isValidCurve(curve)) return null;
  if (lux <= curve[0].lux) return Math.round(curve[0].brightness);
  for (let i = 1; i < curve.length; i++) {
    const left = curve[i - 1];
    const right = curve[i];
    if (lux <= right.lux) {
      // Interpolate in the same log space the curve is drawn in, so the
      // displayed line matches the brightness actually applied.
      const fraction = (Math.log1p(lux) - Math.log1p(left.lux)) /
        (Math.log1p(right.lux) - Math.log1p(left.lux));
      return Math.round(left.brightness + (right.brightness - left.brightness) * fraction);
    }
  }
  return Math.round(curve[curve.length - 1].brightness);
}

class HomeAssistantBrightness {
  constructor({ apply, onTargets = () => {}, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, getWriteInterval = () => WRITE_INTERVAL }) {
    this.apply = apply;
    this.onTargets = onTargets;
    this.now = now;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.getWriteInterval = getWriteInterval;
    this.timer = null;
    this.monitors = {};
    this.displays = new Map();
    this.lastTargets = '{}';
    this.blocked = false;
    this.sample = null;
    this.displaySettings = null;
  }

  configure(settings) {
    if (!settings?.enabled || settings.active !== 'homeAssistant') {
      this.stop();
      return;
    }
    const options = settings.sensors?.homeAssistant || {};
    const smoothingMs = 1000 * (inRange(options.smoothingSeconds, 60) ? options.smoothingSeconds : 3);
    if (this.sample && smoothingMs !== this.smoothingMs) {
      // Lengthening the filter must not replay an already settled change.
      const now = this.now();
      this.sample = { from: this._filteredLux(now), lux: this.sample.lux, time: now };
    }
    this.smoothingMs = smoothingMs;
    this.threshold = inRange(options.threshold, 20) ? options.threshold : 2;
    this.manualPauseMs = 60000 * (inRange(options.manualPauseMinutes, 120) ? options.manualPauseMinutes : 5);
    this.transition = options.transition !== false;
    this.step = inRange(options.step, MAX_STEP) && options.step >= 1 ? Math.round(options.step) : TRANSITION_STEP;
    this.displaySettings = options.displays || {};
    // An explicit curve edit should take effect even within the noise threshold.
    for (const display of this.displays.values()) display.target = null;
    this.setMonitors(this.monitors);
  }

  setMonitors(monitors) {
    this.monitors = monitors || {};
    if (!this.displaySettings) return;
    const next = new Map();
    for (const [key, monitor] of Object.entries(this.monitors)) {
      const config = this.displaySettings[key];
      if (!monitor?.id || config?.enabled !== true) continue;
      let display = this.displays.get(key);
      if (!display || display.id !== monitor.id) {
        display = { id: monitor.id, target: null, level: null, nextWrite: 0, manualAt: null };
      }
      next.set(key, display);
    }
    this.displays = next;
    this._update();
  }

  setLux(lux) {
    if (!this.displaySettings) return;
    const now = this.now();
    if (!isValidLux(lux)) {
      // An unavailable sensor must stop even an in-progress transition.
      this.sample = null;
      for (const display of this.displays.values()) {
        display.target = null;
        display.level = null;
      }
    } else if (lux !== this.sample?.lux) {
      // Start from the current filtered value. Repeated readings must not
      // restart the ramp, and a single event must settle without another push.
      this.sample = { from: this.sample ? this._filteredLux(now) : lux, lux, time: now };
    }
    this._update(now);
  }

  _filteredLux(now) {
    const { from, lux, time } = this.sample;
    const elapsed = Math.max(0, now - time);
    if (elapsed >= this.smoothingMs) return lux;
    return from + (lux - from) * (elapsed / this.smoothingMs);
  }

  // Gradual changes follow the display update rate set in display settings.
  _writeInterval() {
    const interval = this.getWriteInterval();
    return Number.isFinite(interval) && interval >= 50 ? interval : WRITE_INTERVAL;
  }

  pauseManual(id) {
    const now = this.now();
    for (const display of this.displays.values()) {
      if (id != null && display.id !== id) continue;
      display.manualAt = now;
      display.level = null; // Re-read the manual level when resuming.
      display.nextWrite = now + this._writeInterval();
    }
    this._update(now);
  }

  resumeDisplay(key) {
    const display = this.displays.get(key);
    if (!display || display.manualAt === null) return;
    // Clear just this hold. The normal update path still owns the cooldown,
    // global policy, valid sensor sample and fade from the manual level.
    display.manualAt = null;
    this._update();
  }

  setBlocked(blocked) {
    if (this.blocked === blocked) return;
    this.blocked = blocked;
    for (const display of this.displays.values()) display.level = null;
    this._update();
  }

  stop() {
    this.displaySettings = null;
    this.sample = null;
    this.blocked = false;
    this.displays.clear();
    this._update();
  }

  _moveTowardsTarget(display, monitor, now) {
    if (display.level === display.target) return Infinity;
    if (now < display.nextWrite) return display.nextWrite;
    // Monitor readback can lag writes. Track the last command until
    // control changes hands, even if the inventory object is replaced.
    if (display.level === null && inRange(monitor.brightness, 100)) {
      display.level = Math.round(monitor.brightness);
    }
    if (display.level === display.target) return Infinity;
    const delta = display.target - (display.level ?? display.target);
    const stepped = this.transition && Math.abs(delta) > this.step;
    display.level = stepped ? display.level + Math.sign(delta) * this.step : display.target;
    display.nextWrite = now + this._writeInterval();
    this.apply(display.id, display.level);
    return stepped ? display.nextWrite : Infinity;
  }

  _update(now = this.now()) {
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
    const targets = {};
    let next = Infinity;
    if (this.sample && this.displays.size) {
      const lux = this._filteredLux(now);
      if (lux !== this.sample.lux) next = Math.min(now + this._writeInterval(), this.sample.time + this.smoothingMs);
      for (const [key, display] of this.displays) {
        const desired = getBrightnessFromLux(lux, this.displaySettings[key].curve);
        if (desired === null) continue;
        // Apply hysteresis after each display's curve. Two displays can
        // legitimately react differently to the very same change in lux.
        if (display.target === null || Math.abs(display.target - desired) >= this.threshold) {
          display.target = desired;
        }
        if (display.manualAt !== null && display.manualAt + this.manualPauseMs <= now) display.manualAt = null;
        const pausedUntil = display.manualAt === null ? 0 : display.manualAt + this.manualPauseMs;
        targets[key] = { brightness: display.target, pausedUntil };
        if (!this.blocked) {
          const due = pausedUntil || this._moveTowardsTarget(display, this.monitors[key], now);
          next = Math.min(next, due);
        }
      }
    }
    if (!this.blocked && next < Infinity) {
      this.timer = this.setTimer(() => this._update(), Math.max(1, Math.ceil(next - now)));
    }
    const serialized = JSON.stringify(targets);
    if (serialized !== this.lastTargets) {
      this.lastTargets = serialized;
      this.onTargets(targets);
    }
  }
}

module.exports = { HomeAssistantBrightness, DEFAULT_CURVE, isValidLux, isValidCurve, getBrightnessFromLux };
