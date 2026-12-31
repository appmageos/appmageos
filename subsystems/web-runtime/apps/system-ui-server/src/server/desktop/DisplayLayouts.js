// The arrangement of each set of monitors, remembered: a laptop at the desk, at the projector and alone
// each come back as they were left (Settings > Display). Pure functions; helpers/os-config/Display.js reads
// and writes the file.
import { followsWindow } from "../../client/core/DisplayArrangement.js";

const MAX_SETS = 50;
const VALUE = Object.freeze({
  name: /^[^\s[\]'"`$;&|<>\\()]{1,64}$/u,
  mode: /^\d{2,5}x\d{2,5}(@\d{1,4}(\.\d+)?)?$/u,
  position: /^-?\d{1,6},-?\d{1,6}$/u,
  transform: /^(normal|90|180|270|flipped(-(90|180|270))?)$/u,
});

/** The compositor's stand-in while no monitor is connected is not a monitor. */
export const realDisplays = (displays) => (displays || []).filter((d) => d?.name && !/^(HEADLESS|NOOP)/u.test(d.name));

/** One string per set of connected monitors: the ports and what is on them, in any order. */
export const setKey = (displays) => realDisplays(displays).map((d) => `${d.name} ${d.description || ""}`.trim()).sort().join(" | ");

/** Whether this monitor shows another one's picture. */
export const isMirrored = (monitor) => monitor?.enabled !== false && typeof monitor?.mirror === "string" && monitor.mirror !== "";

/** Saved monitors that can be applied now: connected, with values a command line and an ini section can hold. */
export function applicable(monitors, displays = null) {
  const connected = displays?.length ? new Set(displays.map((d) => d.name)) : null;
  const list = (Array.isArray(monitors) ? monitors : [])
    .filter((m) => VALUE.name.test(String(m?.name ?? "")) && (!connected || connected.has(m.name)))
    .filter((m) => ["mode", "position", "transform"].every((key) => !m[key] || VALUE[key].test(String(m[key]))));
  // A picture to copy needs a monitor that is on and shows its own.
  const sources = new Set(list.filter((m) => m.enabled !== false && !isMirrored(m)).map((m) => m.name));
  return list.map((saved) => {
    // The window has another size today than when this was saved.
    const live = followsWindow(saved) && displays?.find((d) => d.name === saved.name && d.currentMode);
    const m = live ? { ...saved, mode: runningMode(live) } : saved;
    if (!m.mirror || (isMirrored(m) && sources.has(m.mirror))) return m;
    const { mirror: _gone, ...own } = m;
    return own;
  });
}

const runningMode = (d) => `${d.currentMode}${d.currentRefresh ? `@${d.currentRefresh}` : ""}`;
const sameNumber = (a, b, within) => Math.abs((Number(a) || 0) - (Number(b) || 0)) <= within;

/** Whether the monitors already are as saved. A mirrored one cannot be read back, so it is not compared. */
export function matchesLive(monitors, displays) {
  return monitors.every((m) => {
    if (isMirrored(m)) return true;
    const live = (displays || []).find((d) => d.name === m.name);
    if (!live || (live.enabled !== false) !== (m.enabled !== false)) return false;
    if (m.enabled === false) return true;
    const [mode, rate] = String(m.mode || "").split("@");
    return (!mode || mode === live.currentMode) && (!rate || !live.currentRefresh || sameNumber(rate, live.currentRefresh, 0.5))
      && (m.position || "0,0") === (live.position || "0,0") && (m.transform || "normal") === (live.transform || "normal")
      && sameNumber(m.scale || 1, live.scale || 1, 0.01);
  });
}

/** At least one monitor on: with the only lit one unplugged, a laptop whose own screen was off would stay dark. */
export function withOneOn(monitors, displays) {
  if (!monitors.length || monitors.some((m) => m.enabled !== false && !isMirrored(m))) return monitors;
  const pick = monitors.find((m) => /^(eDP|LVDS|DSI)/u.test(m.name)) || monitors[0];
  const live = displays.find((d) => d.name === pick.name) || {};
  const { mirror: _none, ...own } = pick;
  return monitors.map((m) => (m === pick ? { ...own, enabled: true, mode: own.mode || live.preferredMode || live.modes?.[0]?.mode, position: "0,0" } : m));
}

/** Where a monitor's picture lies on the desktop, in the desktop's own units; null when it has no size of its own. */
function area(monitor) {
  const [width, height] = String(monitor.mode || "").split("@")[0].split("x").map(Number);
  if (monitor.enabled === false || isMirrored(monitor) || !(width > 0) || !(height > 0)) return null;
  const [x, y] = String(monitor.position || "0,0").split(",").map(Number);
  const scale = Number(monitor.scale) || 1;
  const turned = /(90|270)$/u.test(monitor.transform || "");
  // Cut off, not rounded, as the compositor does: a rounded size reaches a pixel into the monitor beside it.
  return { x, y, width: Math.floor((turned ? height : width) / scale), height: Math.floor((turned ? width : height) / scale) };
}

const overlap = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

/**
 * No monitor on top of another. The compositor moves the monitor that is left to 0,0 when the other one goes away
 * (some do that for a second when they wake) and puts the other one back at its written place, which can be the same
 * spot. Such a monitor goes to the right of the others; the built-in screen stays where it is.
 */
export function withoutOverlap(monitors) {
  const placed = [];
  const moved = new Map();
  const builtInFirst = [...monitors].sort((a, b) => Number(/^(eDP|LVDS|DSI)/u.test(b.name)) - Number(/^(eDP|LVDS|DSI)/u.test(a.name)));
  for (const monitor of builtInFirst) {
    const box = area(monitor);
    if (!box) continue;
    if (placed.some((other) => overlap(box, other))) {
      box.x = Math.max(...placed.map((other) => other.x + other.width));
      box.y = 0;
      moved.set(monitor, `${box.x},${box.y}`);
    }
    placed.push(box);
  }
  return moved.size ? monitors.map((m) => (moved.has(m) ? { ...m, position: moved.get(m) } : m)) : monitors;
}

/** What to show for the monitors connected now: the remembered arrangement, else what is on the screens. */
export function layoutFor(displays, layouts, live) {
  const kept = layouts?.sets?.[setKey(displays)];
  const monitors = applicable(kept?.monitors, displays);
  const complete = displays.every((d) => monitors.some((m) => m.name === d.name));
  return { remembered: Boolean(kept) && complete, monitors: withOneOn(withoutOverlap(complete ? monitors : live), displays), mainMonitor: kept && complete ? kept.mainMonitor : undefined };
}

/** The remembered arrangements with this one added; the oldest go first when there are too many. */
export function withLayout(layouts, displays, { monitors, mainMonitor }, now) {
  const sets = { ...(layouts?.sets || {}), [setKey(displays)]: { monitors, ...(typeof mainMonitor === "string" ? { mainMonitor } : {}), at: now } };
  const newest = Object.entries(sets).sort((a, b) => (b[1].at || 0) - (a[1].at || 0)).slice(0, MAX_SETS);
  return { version: 1, sets: Object.fromEntries(newest) };
}

/** Display settings' screens from the live list, for a group that has none saved yet. */
export function monitorsFromDisplays(displays) {
  return (displays || []).filter((d) => d?.name).map((d) => ({ name: d.name, enabled: d.enabled !== false, // The mode it runs now, with its rate: a screen saved without one is set to a default resolution.
    mode: d.currentMode ? runningMode(d) : undefined,
    position: d.position || "0,0", transform: d.transform || "normal", scale: Number(d.scale) || 1 }));
}
