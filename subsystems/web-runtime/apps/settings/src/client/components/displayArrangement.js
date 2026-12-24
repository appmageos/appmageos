// Where monitors sit beside each other (Settings > Display). Pure: no page, no network.
//
// Positions are what the compositor uses: logical pixels, so a monitor's size is its resolution, turned
// by its rotation and divided by its scale. Two monitors must touch, or the pointer cannot cross between
// them, and must not overlap. Every function returns new monitor records.

const SIDES = Object.freeze({ left: "left", right: "right", up: "above", down: "below" });
/** How much of an edge two monitors share at least, so the pointer finds the way across. */
const MIN_SHARED = 80;

/** Whether a monitor has its own place: on, and not showing the main monitor's picture. */
export const isPlaced = (monitor) => monitor?.enabled !== false && !monitor?.mirror;

/** A monitor's size on the desktop. */
export function logicalSize(monitor) {
  const [w, h] = String(monitor?.mode || "").split("@")[0].split("x").map(Number);
  const scale = Number(monitor?.scale) > 0 ? Number(monitor.scale) : 1;
  const size = { width: Math.round((w || 1280) / scale), height: Math.round((h || 720) / scale) };
  return /90|270/u.test(String(monitor?.transform || "")) ? { width: size.height, height: size.width } : size;
}

export function rectOf(monitor) {
  const [x, y] = String(monitor?.position || "0,0").split(",").map((n) => Math.round(Number(n)) || 0);
  return { x: x || 0, y: y || 0, ...logicalSize(monitor) };
}

const overlaps = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

const clamp = (value, low, high) => Math.min(Math.max(value, low), Math.max(low, high));

/** `value`, or the nearest of `lines` when one is within `reach`. */
function snapLine(value, lines, reach) {
  const best = lines.reduce((a, b) => (Math.abs(b - value) < Math.abs(a - value) ? b : a));
  return Math.abs(best - value) <= reach ? best : value;
}

/**
 * The nearest place to (x, y) where `size` touches one of `others` and overlaps none. Along the shared edge
 * it lines up with the other's start, middle or end within `reach`.
 */
export function snapPosition(size, others, { x, y }, { reach = 0, side = null } = {}) {
  if (!others.length) return { x: 0, y: 0 };
  const along = (start, length, own, wanted) => {
    const shared = Math.min(MIN_SHARED, length, own);
    return snapLine(clamp(wanted, start - own + shared, start + length - shared), [start, start + Math.round((length - own) / 2), start + length - own], reach);
  };
  const places = [];
  for (const o of others) {
    const rowY = along(o.y, o.height, size.height, y);
    const columnX = along(o.x, o.width, size.width, x);
    places.push({ side: "left", x: o.x - size.width, y: rowY }, { side: "right", x: o.x + o.width, y: rowY },
      { side: "above", x: columnX, y: o.y - size.height }, { side: "below", x: columnX, y: o.y + o.height });
  }
  const free = places.filter((p) => (!side || p.side === side) && !others.some((o) => overlaps({ x: p.x, y: p.y, width: size.width, height: size.height }, o)));
  if (!free.length) return null;
  const distance = (p) => (p.x - x) ** 2 + (p.y - y) ** 2;
  const best = free.reduce((a, b) => (distance(b) < distance(a) ? b : a));
  return { x: best.x, y: best.y };
}

/** The top left corner of the arrangement at 0,0. */
export function normalized(monitors) {
  const placed = monitors.filter(isPlaced).map(rectOf);
  if (!placed.length) return monitors.map((m) => ({ ...m }));
  const minX = Math.min(...placed.map((r) => r.x));
  const minY = Math.min(...placed.map((r) => r.y));
  return monitors.map((m) => {
    if (!isPlaced(m)) return { ...m };
    const rect = rectOf(m);
    return { ...m, position: `${rect.x - minX},${rect.y - minY}` };
  });
}

/** After a size, rotation or on/off change: no gaps and no overlaps, everything as near as possible to where it was. */
export function tidy(monitors) {
  const next = monitors.map((m) => ({ ...m }));
  const order = next.filter(isPlaced).sort((a, b) => rectOf(a).x - rectOf(b).x || rectOf(a).y - rectOf(b).y);
  const done = [];
  for (const monitor of order) {
    const rect = rectOf(monitor);
    if (done.length) Object.assign(rect, snapPosition(rect, done, rect) || {});
    monitor.position = `${rect.x},${rect.y}`;
    done.push(rect);
  }
  return normalized(next);
}

const placedOthers = (monitors, index) => monitors.filter((m, i) => i !== index && isPlaced(m)).map(rectOf);

/** Where the monitor would land when dropped at (x, y), before the arrangement is moved back to 0,0. */
export function dropPosition(monitors, index, point, reach) {
  return snapPosition(logicalSize(monitors[index]), placedOthers(monitors, index), point, { reach });
}

/** The arrangement with a monitor dropped at (x, y). */
export function dropped(monitors, index, point, reach) {
  const place = dropPosition(monitors, index, point, reach);
  return place ? tidy(monitors.map((m, i) => (i === index ? { ...m, position: `${place.x},${place.y}` } : m))) : monitors;
}

/** The arrangement with a monitor moved to the left, right, up or down side of its neighbours. */
export function movedTo(monitors, index, direction) {
  const others = placedOthers(monitors, index);
  if (!SIDES[direction] || !others.length || !isPlaced(monitors[index])) return monitors;
  const rect = rectOf(monitors[index]);
  const sideways = direction === "left" || direction === "right";
  // From beside to above: line up with the neighbour instead of keeping a corner in touch.
  const nearest = others.reduce((a, b) => (Math.hypot(b.x - rect.x, b.y - rect.y) < Math.hypot(a.x - rect.x, a.y - rect.y) ? b : a));
  const wanted = sideways ? { x: rect.x, y: overlapsAlong(rect.y, rect.height, nearest.y, nearest.height) ? rect.y : nearest.y }
    : { x: overlapsAlong(rect.x, rect.width, nearest.x, nearest.width) ? rect.x : nearest.x, y: rect.y };
  const place = snapPosition(rect, others, wanted, { side: SIDES[direction] });
  return place ? tidy(monitors.map((m, i) => (i === index ? { ...m, position: `${place.x},${place.y}` } : m))) : monitors;
}

const overlapsAlong = (a, aLength, b, bLength) => a < b + bLength && b < a + aLength;

/** The monitor with the panel, dock and icons: the chosen one while it is on, else as the shell picks it (outputs.rs). */
export function mainMonitorName(monitors, chosen) {
  const on = monitors.filter(isPlaced);
  if (chosen && on.some((m) => m.name === chosen)) return chosen;
  const rank = (m) => (/^(eDP|LVDS|DSI)/u.test(m.name) ? 0 : 1);
  return [...on].sort((a, b) => rank(a) - rank(b) || rectOf(a).x - rectOf(b).x || rectOf(a).y - rectOf(b).y || (a.name < b.name ? -1 : 1))[0]?.name || null;
}
