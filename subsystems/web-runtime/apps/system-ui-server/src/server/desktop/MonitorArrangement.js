// The monitors as a person speaks of them, and one change to them: "the left one off", "the Dell above the laptop",
// "the second screen at 1440p". Settings > Display, the Assistant and os-cfg end in the same saved display settings.
// Pure: OSConfigurationService reads the monitors and saves the answer.
import { dropped, isOwnScreen, isPlaced, isWindow, logicalSize, mainMonitorName, rectOf, tidy } from "../../client/core/DisplayArrangement.js";

export const SIDES = Object.freeze(["left", "right", "above", "below"]);
export const ROTATIONS = Object.freeze({ 0: "normal", 90: "90", 180: "180", 270: "270" });

const HEIGHTS = Object.freeze({ "720p": 720, "1080p": 1080, "full hd": 1080, "1440p": 1440, "2k": 1440, "4k": 2160, "2160p": 2160, "5k": 2880, "8k": 4320 });

const degrees = (transform) => Number(/(\d+)/u.exec(String(transform || ""))?.[1] || 0);

/** What a person may want to know of each monitor. `monitors`: currentMonitors() of the same displays. */
export function describeMonitors(displays, monitors, chosenMain) {
  const main = mainMonitorName(monitors, chosenMain);
  return monitors.map((m) => {
    const d = displays.find((o) => o.name === m.name) || {};
    const [resolution, refresh] = String(m.mode).split("@");
    const on = m.enabled !== false;
    return {
      name: m.name, description: d.description || m.name, on, main: m.name === main, ...(isOwnScreen(m) ? { laptop: true } : {}), ...(m.mirror ? { mirrors: m.mirror } : {}),
      ...(on ? { resolution, refresh: Math.round(Number(refresh) || 0) || null, scale: m.scale, rotation: degrees(m.transform), position: m.position } : {}),
      resolutions: [...new Set((d.modes || []).map((o) => o.mode))],
    };
  });
}

/** The one monitor somebody means, as { name }, or { error } with what there is. */
export function findMonitor(described, wanted, { besides = null } = {}) {
  const text = String(wanted ?? "").trim().toLowerCase();
  const said = text.replace(/^(the|my)\s+/u, "").replace(/\s+(one|monitor|display|screen)$/u, "").trim();
  const all = described.filter((m) => m.name !== besides);
  const only = (list) => (list.length === 1 ? list : null);
  const placed = all.filter((m) => m.on && !m.mirrors);
  const at = (m) => m.position.split(",").map(Number);
  const edge = (axis, sign) => {
    const sorted = [...placed].sort((a, b) => sign * (at(a)[axis] - at(b)[axis]));
    return sorted.length > 1 && at(sorted[0])[axis] !== at(sorted[1])[axis] ? [sorted[0]] : null;
  };
  const found = only(all.filter((m) => m.name.toLowerCase() === text))
    || (["main", "primary"].includes(said) && only(all.filter((m) => m.main)))
    || (["laptop", "built-in", "internal", "own"].includes(said) && only(all.filter((m) => m.laptop)))
    || (["external", "projector", "tv"].includes(said) && only(all.filter((m) => !m.laptop)))
    || (["other", "second"].includes(said) && only(all.filter((m) => !m.main)))
    || (said === "left" && edge(0, 1)) || (said === "right" && edge(0, -1))
    || (["top", "upper"].includes(said) && edge(1, 1)) || (["bottom", "lower"].includes(said) && edge(1, -1))
    || (said && only(all.filter((m) => m.description.toLowerCase().includes(said))));
  if (found) return { name: found[0].name };
  return { error: `Not clear which display "${wanted}" is. There are: ${all.map((m) => `${m.name} (${m.description})`).join(", ") || "none"}.` };
}

/** The mode for what was asked, or null. Without a rate: the one now if the resolution has it, else the highest up to 60. */
function chooseMode(display, now, { resolution, refresh }) {
  const wanted = String(resolution || now.split("@")[0]).trim().toLowerCase().replace(/\s*[×x]\s*/u, "x");
  const size = (o) => o.mode.split("x").map(Number);
  const named = (display.modes || []).filter((o) => (HEIGHTS[wanted] ? size(o)[1] === HEIGHTS[wanted] : o.mode === wanted)
    || (wanted === "highest" && o.mode === (display.preferredMode || display.modes[0].mode)));
  // "1440p" on an ultrawide monitor is its own 1440 lines, the widest there are.
  const widest = Math.max(...named.map((o) => size(o)[0]));
  const modes = named.filter((o) => size(o)[0] === widest);
  if (!modes.length) return null;
  const near = (rate) => modes.filter((o) => Math.abs(o.refresh - rate) <= 1).sort((a, b) => Math.abs(a.refresh - rate) - Math.abs(b.refresh - rate))[0];
  const pick = refresh ? near(refresh) : near(Number(now.split("@")[1]) || 60) || [...modes].sort((a, b) => (b.refresh <= 60.5) - (a.refresh <= 60.5) || b.refresh - a.refresh)[0];
  return pick ? `${pick.mode}@${pick.refresh}` : null;
}

/** `index` on that side of `of`; what stands there already makes room. */
function beside(monitors, index, of, side) {
  const own = logicalSize(monitors[index]);
  const near = rectOf(monitors[of]);
  const at = { left: { x: near.x - own.width, y: near.y }, right: { x: near.x + near.width, y: near.y },
    above: { x: near.x, y: near.y - own.height }, below: { x: near.x, y: near.y + near.height } }[side];
  const [axis, length, sign] = { left: ["x", "width", -1], right: ["x", "width", 1], above: ["y", "height", -1], below: ["y", "height", 1] }[side];
  const moved = monitors.map((m, i) => {
    if (i === index || i === of || !isPlaced(m)) return m;
    const r = rectOf(m);
    const cross = axis === "x" ? r.y < at.y + own.height && at.y < r.y + r.height : r.x < at.x + own.width && at.x < r.x + r.width;
    const beyond = sign > 0 ? r[axis] >= near[axis] + near[length] : r[axis] + r[length] <= near[axis];
    if (!cross || !beyond) return m;
    r[axis] += sign * own[length];
    return { ...m, position: `${r.x},${r.y}` };
  });
  return dropped(moved, index, at, 0);
}

/**
 * The display settings after one change: { monitors, mainMonitor, name } or { code, error }.
 * change: { monitor, on, mirror, side, of, resolution, refresh, scale, rotation, main }.
 */
export function changeMonitor({ displays, monitors, mainMonitor }, change) {
  const described = describeMonitors(displays, monitors, mainMonitor);
  const no = (code, error) => ({ code, error });
  const which = findMonitor(described, change.monitor);
  if (which.error) return no("DISPLAY_NOT_FOUND", which.error);
  const { name } = which;
  const index = monitors.findIndex((m) => m.name === name);
  const display = displays.find((d) => d.name === name) || {};
  const target = { ...monitors[index] };
  let main = mainMonitor;

  if (change.on === false) {
    if (Object.keys(change).some((key) => !["monitor", "on"].includes(key))) return no("INVALID_INPUT", "A display that is switched off cannot be changed at the same time.");
    if (!monitors.some((m, i) => i !== index && isPlaced(m))) return no("LAST_DISPLAY", `${name} is the only display showing the desktop: it stays on.`);
    const next = monitors.map(({ mirror, ...m }, i) => (i === index ? { ...m, enabled: false } : { ...m, ...(mirror && mirror !== name ? { mirror } : {}) }));
    return { monitors: tidy(next), mainMonitor: main, name };
  }
  const wasPlaced = isPlaced(target);
  target.enabled = true;
  if (change.mirror) {
    const of = findMonitor(described, change.mirror, { besides: name });
    if (of.error) return no("DISPLAY_NOT_FOUND", of.error);
    if (!isPlaced(monitors.find((m) => m.name === of.name))) return no("DISPLAY_OFF", `${of.name} has no picture of its own to show.`);
    if (monitors.some((m) => m.mirror === name)) return no("DISPLAY_IS_MIRRORED", `${name} is itself shown on another display.`);
    target.mirror = of.name;
  } else if (change.on === true || change.side || change.main) delete target.mirror;

  if (isWindow(target) && ["window", "automatic"].includes(String(change.resolution || "").trim().toLowerCase())) delete target.ownSize;
  else if (change.resolution || change.refresh) {
    const mode = chooseMode(display, target.mode, change);
    if (!mode) return no("MODE_NOT_OFFERED", `${name} does not offer this. It has: ${[...new Set((display.modes || []).map((o) => `${o.mode}@${Math.round(o.refresh)}`))].join(", ")}.`);
    target.mode = mode;
    if (isWindow(target)) target.ownSize = true;
  }
  if (change.scale) target.scale = change.scale;
  if (change.rotation !== undefined) target.transform = ROTATIONS[change.rotation];
  if (change.main) main = name;

  let next = monitors.map((m, i) => (i === index ? target : { ...m }));
  if (isPlaced(target)) {
    if (change.side) {
      const others = describeMonitors(displays, next, main);
      const of = findMonitor(others, change.of || (target.name === mainMonitorName(monitors, mainMonitor) ? "other" : "main"), { besides: name });
      if (of.error) return no("DISPLAY_NOT_FOUND", of.error);
      const near = next.findIndex((m) => m.name === of.name);
      if (!isPlaced(next[near])) return no("DISPLAY_OFF", `${of.name} is off or shows another display's picture.`);
      next = beside(next, index, near, change.side);
    } else if (!wasPlaced) {
      const right = Math.max(0, ...next.filter((m, i) => i !== index && isPlaced(m)).map(rectOf).map((r) => r.x + r.width));
      target.position = `${right},0`;
    }
  }
  return { monitors: tidy(next), mainMonitor: main, name };
}

/** Whether the monitors show what was asked for. The size of a screen that follows its window is the window's to say. */
export function showsWhatWasAsked(goal, shown, following = []) {
  const keys = ["on", "main", "mirrors", "resolution", "refresh", "scale", "rotation", "position"];
  return goal.every((g) => {
    const now = shown.find((m) => m.name === g.name);
    return keys.every((key) => (following.includes(g.name) && (key === "resolution" || key === "refresh")) || now?.[key] === g[key]);
  });
}
