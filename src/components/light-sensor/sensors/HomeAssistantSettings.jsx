import { useEffect, useId, useRef, useState } from "react";
import { SettingsChild, SettingsOption } from "../../SettingsOption";
import { getMonitorName, isAdjustableDisplay } from "../../utilts/monitor.util";
import { BrightnessCurve } from "../BrightnessCurve";

const disconnected = { state: "disconnected", currentLux: null };

function ConnectionForm({ T, config, status, setStatus }) {
  const formId = useId();
  const [url, setUrl] = useState(config.url || "");
  const [entityId, setEntityId] = useState(config.entityId || "");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState(null);
  const password = useRef(null);
  const reuseToken = status.hasToken && url.trim() === config.url;
  const error = failure || status.error;
  const connected = status.state === "connected";
  const [expanded, setExpanded] = useState(!connected && (!config.url || !config.entityId));
  const editing = useRef(false);
  // Only react to connection transitions. Incoming lux readings must not
  // close a manually opened form, and reconnects must not interrupt edits.
  const loading = status === disconnected;
  useEffect(() => {
    if (!loading && !editing.current) setExpanded(!connected);
  }, [loading, connected]);

  async function connect(event) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setFailure(null);
    // Keep secrets out of React state and the general settings/logging path.
    const token = password.current.value.trim();
    password.current.value = "";
    try {
      const result = await window.ipc.invoke("ha-connect", { url: url.trim(), entityId: entityId.trim(), token });
      if (result.state === "connected") {
        editing.current = false;
        setStatus(result);
        setExpanded(false);
      } else {
        setFailure(result.error || "network");
        setExpanded(true);
      }
    } catch {
      setFailure("network");
      setExpanded(true);
    } finally {
      setBusy(false);
    }
  }

  async function forget() {
    editing.current = false;
    setExpanded(true);
    setFailure(null);
    setBusy(true);
    password.current.value = "";
    try {
      setStatus(await window.ipc.invoke("ha-forget"));
    } catch {
      setFailure("storage");
    } finally {
      setBusy(false);
    }
  }

  return (
    <SettingsOption className="ha-settings ha-connection" title="Home Assistant" description={T.t("SETTINGS_HA_DESC")}
      input={<div className="ha-connection-summary">
        <div className="ha-connection-status">
          <div className="ha-state" data-state={status.state}>
            {T.t("SETTINGS_HA_STATE_" + status.state.toUpperCase())}
            {Number.isFinite(status.currentLux) && <strong>{status.currentLux.toLocaleString()} lx</strong>}
          </div>
          {status.lastReadingAt && <time dateTime={new Date(status.lastReadingAt).toISOString()}
            title={new Date(status.lastReadingAt).toLocaleString()}>
            {T.t("SETTINGS_HA_RECEIVED", new Date(status.lastReadingAt).toLocaleTimeString())}
          </time>}
        </div>
        <button type="button" className="ha-disclosure" aria-controls={formId} aria-expanded={expanded}
          aria-label={T.t("SETTINGS_HA_CONNECTION")} onClick={() => setExpanded(!expanded)}>
          <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
            <path d="m3 6 5 5 5-5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
      </div>}>
      <div id={formId} hidden={!expanded}>
        <SettingsChild>
          <form className="ha-form" onSubmit={connect} onChange={() => { editing.current = true; setFailure(null); }} autoComplete="off">
            <label>
              {T.t("SETTINGS_HA_URL")}
              <input type="text" required disabled={busy} spellCheck={false} placeholder="http://homeassistant.local:8123"
                value={url} onChange={e => setUrl(e.target.value)} />
            </label>
            <label>
              {T.t("SETTINGS_HA_ENTITY")}
              <input type="text" required disabled={busy} spellCheck={false} placeholder="sensor.living_room_illuminance"
                value={entityId} onChange={e => setEntityId(e.target.value)} />
            </label>
            <label>
              {T.t("SETTINGS_HA_TOKEN")}
              <input type="password" autoComplete="new-password" required={!reuseToken} disabled={busy} ref={password}
                placeholder={T.t(reuseToken ? "SETTINGS_HA_TOKEN_SAVED" : "SETTINGS_HA_TOKEN_HELP")} />
            </label>
            {/^(http|ws):/i.test(url.trim()) && <div className="ha-note">{T.t("SETTINGS_HA_INSECURE")}</div>}
            {error && !busy && <div className="ha-error" role="alert">
              {T.t("SETTINGS_HA_ERROR_" + error.toUpperCase()) || T.t("SETTINGS_HA_ERROR_NETWORK")}
            </div>}
            <div className="ha-actions">
              <button className="button button-primary" type="submit" disabled={busy}>
                {T.t(busy ? "SETTINGS_HA_WAIT" : "SETTINGS_HA_CONNECT")}
              </button>
              {status.hasToken && <button className="button" type="button" disabled={busy} onClick={forget}>
                {T.t("SETTINGS_HA_FORGET")}
              </button>}
            </div>
          </form>
        </SettingsChild>
      </div>
    </SettingsOption>
  );
}

function NumberSetting({ title, unit, value, max, min = 0, onChange }) {
  const [draft, setDraft] = useState(null);
  return (
    <SettingsChild title={title} input={<label className="ha-number">
      <input type="number" aria-label={title} required min={min} max={max} value={draft ?? value}
        onChange={e => setDraft(e.target.value)}
        onKeyDown={e => { if (e.key === "Enter") e.target.blur(); }}
        onBlur={e => {
          const next = Number(e.target.value);
          if (e.target.reportValidity() && next !== value) onChange(next);
          setDraft(null);
        }} />
      <span>{unit}</span>
    </label>} />
  );
}

function DisplaySettings({ T, monitor, index, config, status, onChange }) {
  const panelId = useId();
  const [open, setOpen] = useState(index === 0);
  const [resumeFailed, setResumeFailed] = useState(false);
  const target = status.targets?.[monitor.key];
  const enabled = !!config.enabled;
  const paused = enabled && target?.pausedUntil > Date.now();

  async function resume() {
    setResumeFailed(false);
    try {
      // The main process broadcasts the updated state to the existing listener.
      await window.ipc.invoke("ha-resume-display", monitor.key);
    } catch {
      setResumeFailed(true);
    }
  }

  const name = `#${index + 1} ${getMonitorName(monitor, window.settings.names || {})}`;
  const toggleOpen = () => setOpen(open => !open);
  return (
    <SettingsChild>
      <div>
        <div className="ha-display" onClick={toggleOpen}>
          <span className="ha-display-name">
            <input type="checkbox" checked={enabled} data-checked={enabled} aria-label={name}
              onClick={e => e.stopPropagation()}
              onChange={e => onChange({ enabled: e.target.checked })} />
            <strong>{name}</strong>
          </span>
          {enabled && target && (paused
            ? <span className="ha-note">{T.t("SETTINGS_HA_PAUSED", new Date(target.pausedUntil).toLocaleTimeString())}</span>
            : Number.isFinite(target.brightness) && Number.isFinite(status.currentLux) &&
              <span className="ha-state ha-reading" data-state="connected">
                {T.t("SETTINGS_HA_CURRENT", status.currentLux.toLocaleString(), target.brightness)}
              </span>)}
          {paused && <button className="button" type="button"
            onClick={e => { e.stopPropagation(); resume(); }}>{T.t("SETTINGS_HA_RESUME")}</button>}
          <button type="button" className="ha-disclosure" aria-controls={panelId} aria-expanded={open}
            aria-label={T.t(open ? "SETTINGS_HA_HIDE_CURVE" : "SETTINGS_HA_EDIT_CURVE")}
            onClick={e => { e.stopPropagation(); toggleOpen(); }}>
            <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
              <path d="m3 6 5 5 5-5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
        </div>
        {paused && resumeFailed && <div className="ha-error" role="alert">{T.t("SETTINGS_HA_RESUME_ERROR")}</div>}
        <div id={panelId} hidden={!open}>
          <BrightnessCurve T={T} curve={config.curve} lux={status.currentLux}
            onSave={curve => onChange({ curve })} />
        </div>
      </div>
    </SettingsChild>
  );
}

export function HomeAssistantSettings({ T, lightSensorSettings, monitors }) {
  const [status, setStatus] = useState(disconnected);
  useEffect(() => {
    let pending = true;
    const update = (event, value) => {
      pending = false;
      setStatus(value);
    };
    window.ipc.on("ha-status", update);
    window.ipc.invoke("ha-status").then(value => {
      if (pending) setStatus(value);
    }).catch(() => {
      if (pending) setStatus({ ...disconnected, error: "network" });
    });
    return () => {
      pending = false;
      window.ipc.removeListener("ha-status", update);
    };
  }, []);

  const config = lightSensorSettings.sensors?.homeAssistant || {};
  const displays = Object.values(monitors || {}).filter(m =>
    isAdjustableDisplay(m) && !window.settings.hideDisplays?.[m.key]
  );
  // Merge quick edits while the preload coalesces updates. Connection details
  // always come from the main process, even after editing a curve. Display
  // settings are HA's own, so switching sensors does not inherit them.
  const [changes, setChanges] = useState({ options: {}, displays: {} });
  const options = { ...config, ...changes.options };
  const displaySettings = { ...config.displays, ...changes.displays };
  function updateOptions(patch, displays = changes.displays, flush = false) {
    const next = { options: { ...changes.options, ...patch }, displays };
    setChanges(next);
    window.sendSettings({ lightSensor: {
      ...lightSensorSettings,
      sensors: { ...lightSensorSettings.sensors, homeAssistant: {
        ...config, ...next.options, displays: { ...config.displays, ...next.displays }
      } }
    } }, { flush });
  }
  function updateMonitor(key, patch) {
    const previous = displaySettings[key] || { enabled: false };
    updateOptions({}, { ...changes.displays, [key]: { ...previous, ...patch } }, !!patch.curve);
  }

  const transition = options.transition ?? true;
  return (
    <>
      <ConnectionForm key={JSON.stringify([config.url, config.entityId])} T={T} config={config}
        status={status} setStatus={setStatus} />
      <SettingsOption className="ha-settings" title={T.t("SETTINGS_HA_CURVES")} description={T.t("SETTINGS_HA_CURVES_DESC")}>
        {status.blocked && <SettingsChild title={T.t("SETTINGS_HA_BLOCKED")} />}
        {!displays.length && <SettingsChild title={T.t("GENERIC_NO_COMPATIBLE_DISPLAYS")} />}
        {displays.map((monitor, index) =>
          <DisplaySettings key={monitor.key} T={T} monitor={monitor} index={index} status={status}
            config={displaySettings[monitor.key] || {}} onChange={patch => updateMonitor(monitor.key, patch)} />
        )}
      </SettingsOption>
      <SettingsOption className="ha-settings" title={T.t("SETTINGS_HA_OPTIONS")} description={T.t("SETTINGS_HA_OPTIONS_DESC")}>
        <NumberSetting title={T.t("SETTINGS_HA_SMOOTH")} unit={T.t("GENERIC_SECONDS")}
          value={options.smoothingSeconds ?? 3} max={60} onChange={smoothingSeconds => updateOptions({ smoothingSeconds })} />
        <NumberSetting title={T.t("SETTINGS_HA_THRESHOLD")} unit="%" value={options.threshold ?? 2}
          max={20} onChange={threshold => updateOptions({ threshold })} />
        <NumberSetting title={T.t("SETTINGS_HA_STEP")} unit="%" min={1} value={options.step ?? 5}
          max={100} onChange={step => updateOptions({ step })} />
        <NumberSetting title={T.t("SETTINGS_HA_PAUSE")} unit={T.t("GENERIC_MINUTES")}
          value={options.manualPauseMinutes ?? 5} max={120} onChange={manualPauseMinutes => updateOptions({ manualPauseMinutes })} />
        <SettingsChild title={T.t("SETTINGS_HA_TRANSITION")} input={
          <input type="checkbox" aria-label={T.t("SETTINGS_HA_TRANSITION")} checked={transition} data-checked={transition}
            onChange={e => updateOptions({ transition: e.target.checked })} />
        } />
      </SettingsOption>
    </>
  );
}
