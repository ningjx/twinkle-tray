import { useEffect, useId, useRef, useState } from "react";
import { DEFAULT_CURVE, getBrightnessFromLux, isValidCurve } from "../../light-sensor/home-assistant-brightness";

const LEFT = 48, TOP = 16, WIDTH = 482, HEIGHT = 154, BOTTOM = TOP + HEIGHT;
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const byLux = (a, b) => a.lux - b.lux;
const y = value => BOTTOM - HEIGHT * value / 100;
const position = (event, svg) =>
  new DOMPoint(event.clientX, event.clientY).matrixTransform(svg.getScreenCTM().inverse());

function axes(max) {
  // Only the axis is logarithmic. The controller interpolates in actual lux.
  const scale = WIDTH / Math.log1p(max);
  const x = lux => LEFT + Math.log1p(Math.min(max, lux)) * scale;
  const luxAt = px => clamp(Math.round(Math.expm1((px - LEFT) / scale)), 0, 1000000);
  const ticks = [0];
  for (let tick = 1; tick < max; tick *= 10) {
    if (x(tick) - x(ticks[ticks.length - 1]) >= 42 && x(max) - x(tick) > 80) ticks.push(tick);
  }
  return { x, luxAt, ticks: [...ticks, max] };
}

function curveLine(points, x) {
  const line = [[LEFT, y(points[0].brightness)]];
  for (let i = 0; i < points.length; i++) {
    const from = points[i - 1] || points[i], to = points[i];
    const steps = Math.max(1, Math.ceil((x(to.lux) - x(from.lux)) / 5));
    for (let j = 1; j <= steps; j++) {
      const level = from.brightness + (to.brightness - from.brightness) * j / steps;
      line.push([x(from.lux + (to.lux - from.lux) * j / steps), y(level)]);
    }
  }
  line.push([LEFT + WIDTH, y(points[points.length - 1].brightness)]);
  return line.join(" ");
}

export function BrightnessCurve({ T, curve, lux, onSave }) {
  const gradient = useId();
  const graph = useRef(null);
  const [drag, setDrag] = useState(null);
  const [hover, setHover] = useState(null);
  const [pinned, setPinned] = useState(null);
  const points = drag?.points ?? (isValidCurve(curve) ? curve : DEFAULT_CURVE);
  const max = drag?.max ?? Math.max(1, points[points.length - 1].lux);
  const { x, luxAt, ticks } = axes(max);
  const line = curveLine(points, x);
  const preview = getBrightnessFromLux(lux, points);
  const showing = drag?.index ?? pinned ?? hover;
  const live = preview === null ? null : { lux, brightness: preview };
  // Leave a draggable blue rim when the live reading sits on a control point.
  const overlap = live ? points.findIndex(p =>
    Math.hypot(x(p.lux) - x(lux), y(p.brightness) - y(preview)) < 7) : -1;
  const tooltip = showing === "live" ? live : points[showing];
  const liveLabel = live && T.t("SETTINGS_HA_LIVE", lux.toLocaleString(), preview);
  const anchor = point => ({
    "--point-x": (x(point.lux) / 570 * 100) + "%",
    "--point-y": (y(point.brightness) / 204 * 100) + "%"
  });

  useEffect(() => {
    if (pinned === null) return;
    const dismiss = event => { if (!graph.current?.contains(event.target)) setPinned(null); };
    document.addEventListener("pointerdown", dismiss, true);
    return () => document.removeEventListener("pointerdown", dismiss, true);
  }, [pinned]);

  function inspect(index) {
    return {
      role: "button", tabIndex: 0, "aria-pressed": pinned === index,
      onPointerEnter: () => setHover(index), onPointerLeave: () => setHover(null),
      onFocus: () => setHover(index), onBlur: () => setHover(null),
      onClick: e => { e.stopPropagation(); setPinned(index); },
      onKeyDown: e => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          setPinned(index);
        } else if (e.key === "Escape") {
          setPinned(null);
          setHover(null);
        } else if (index !== "live") keyDown(e, index);
      }
    };
  }

  function remove(index) {
    if (drag || points.length <= 2) return;
    setPinned(null);
    setHover(null);
    onSave(points.filter((_, i) => i !== index));
  }

  function add(point) {
    if (drag || points.length >= 20 || points.some(p => p.lux === point.lux)) return;
    setPinned(null);
    setHover(null);
    onSave([...points, point].sort(byLux));
  }

  function addAt(event) {
    if (event.button !== 0) return;
    setPinned(null);
    const p = position(event, graph.current);
    if (p.x < LEFT || p.x > LEFT + WIDTH || p.y < TOP || p.y > BOTTOM) return;
    add({ lux: luxAt(p.x), brightness: Math.round((BOTTOM - p.y) * 100 / HEIGHT) });
  }

  // Don't let a point cross its neighbors or give two points the same lux.
  function movePoint(index, value, level) {
    const low = Math.floor(points[index - 1]?.lux ?? -1) + 1;
    const high = Math.ceil(points[index + 1]?.lux ?? 1000001) - 1;
    const original = drag?.origin ?? points[index];
    const point = {
      lux: low > high || value === original.lux ? original.lux : clamp(value, low, high),
      brightness: clamp(level, 0, 100)
    };
    return points.map((p, i) => i === index ? point : p);
  }

  function startDrag(event, index) {
    if (event.button !== 0 || drag) return;
    setPinned(null);
    event.currentTarget.setPointerCapture(event.pointerId);
    // Keep the initial axis scale and grab offset even when moving the last point.
    setDrag({ id: event.pointerId, index, max, points, origin: points[index], start: position(event, graph.current) });
  }

  function dragPoint(event, commit) {
    if (drag?.id !== event.pointerId) return;
    const { index, start, origin } = drag;
    const cursor = position(event, graph.current);
    const dx = cursor.x - start.x, dy = cursor.y - start.y;
    const next = movePoint(index,
      Math.abs(dx) < 3 ? origin.lux : luxAt(x(origin.lux) + dx),
      Math.abs(dy) < 2 ? origin.brightness : Math.round(origin.brightness - dy * 100 / HEIGHT)
    );
    if (!commit) {
      setDrag({ ...drag, points: next });
      return;
    }
    // Commit the release position once. A click or a canceled gesture never saves.
    setDrag(null);
    if (next[index].lux !== origin.lux || next[index].brightness !== origin.brightness) onSave(next);
  }

  function cancelDrag(event) {
    if (drag?.id === event.pointerId) setDrag(null);
  }

  function keyDown(event, index) {
    if (drag) return;
    const { key } = event;
    const point = points[index];
    const step = event.shiftKey ? 10 : 1;
    if (key === "Delete" || key === "Backspace") {
      event.preventDefault();
      if (!event.repeat) remove(index);
      return;
    }
    if (key === "Insert") {
      event.preventDefault();
      const neighbor = points[index + 1] || points[index - 1];
      if (!event.repeat) add({ lux: (point.lux + neighbor.lux) / 2, brightness: (point.brightness + neighbor.brightness) / 2 });
      return;
    }
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(key)) return;
    event.preventDefault();
    const next = movePoint(index,
      point.lux + (key === "ArrowRight" ? step : key === "ArrowLeft" ? -step : 0),
      point.brightness + (key === "ArrowUp" ? step : key === "ArrowDown" ? -step : 0));
    if (next[index].lux !== point.lux || next[index].brightness !== point.brightness) onSave(next);
  }

  return (
    <div className="ha-curve">
      <div className="ha-chart">
        <svg className="ha-plot" ref={graph} viewBox="0 0 570 204" role="group" aria-label={T.t("SETTINGS_HA_CURVES")}
          onClick={addAt}>
          <defs>
            <linearGradient id={gradient} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--ha-accent)" stopOpacity="0.14" />
              <stop offset="100%" stopColor="var(--ha-accent)" stopOpacity="0.015" />
            </linearGradient>
          </defs>
          {[0, 25, 50, 75, 100].map(level =>
            <g key={level}>
              <line x1={LEFT} x2={LEFT + WIDTH} y1={y(level)} y2={y(level)} />
              <text x={LEFT - 9} y={y(level) + 4} textAnchor="end">{level}%</text>
            </g>
          )}
          {ticks.map(tick =>
            <text key={tick} x={x(tick)} y="192" textAnchor="middle">{tick}{tick === max ? " lx" : ""}</text>
          )}
          <polygon fill={"url(#" + gradient + ")"} points={LEFT + "," + BOTTOM + " " + line + " " + (LEFT + WIDTH) + "," + BOTTOM} />
          <polyline points={line} />
          {live && <g className="ha-marker">
            <line x1={x(lux)} x2={x(lux)} y1={y(preview)} y2={BOTTOM} />
          </g>}
          {points.map((point, i) =>
            <g className="ha-handle" key={i} {...inspect(i)} data-dragging={drag?.index === i}
              aria-label={point.lux + " lx → " + point.brightness + "%"}
              aria-keyshortcuts="ArrowLeft ArrowRight ArrowUp ArrowDown Insert Delete"
              transform={"translate(" + x(point.lux) + " " + y(point.brightness) + ")"}
              onPointerDown={e => startDrag(e, i)} onPointerMove={e => dragPoint(e, false)}
              onPointerUp={e => dragPoint(e, true)} onLostPointerCapture={cancelDrag} onPointerCancel={cancelDrag}
              onContextMenu={e => { e.preventDefault(); remove(i); }}>
              <circle className="ha-hit" r="11" />
              <circle className="ha-dot" r={overlap === i ? 9 : drag?.index === i ? 6 : 5} />
            </g>
          )}
          {live && <g className="ha-live" {...inspect("live")} aria-label={liveLabel}
            onPointerDown={e => { if (e.button === 0) e.currentTarget.setPointerCapture(e.pointerId); }}
            onContextMenu={e => e.preventDefault()}>
            <circle cx={x(lux)} cy={y(preview)} r={overlap >= 0 ? 4 : 6} />
          </g>}
        </svg>
        {tooltip && <span className="ha-tip" style={anchor(tooltip)} data-below={tooltip.brightness > 70} data-live={showing === "live"}>
          {showing === "live" ? liveLabel : tooltip.lux + " lx → " + tooltip.brightness + "%"}
        </span>}
      </div>
      <div className="ha-legend">
        <span className="ha-note">{T.t("SETTINGS_HA_GRAPH_HELP")}</span>
        {preview !== null && <span className="ha-preview">{T.t("SETTINGS_HA_PREVIEW", lux.toLocaleString(), preview)}</span>}
        <button className="ha-reset-curve" type="button" title={T.t("SETTINGS_HA_RESET")} aria-label={T.t("SETTINGS_HA_RESET")}
          disabled={!!drag} onClick={() => { setPinned(null); setHover(null); onSave(DEFAULT_CURVE); }}>
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"
            strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M2.5 2.5v4h4M2.7 6.3a5.6 5.6 0 1 1 .5 4.5" />
          </svg>
        </button>
      </div>
    </div>
  );
}
