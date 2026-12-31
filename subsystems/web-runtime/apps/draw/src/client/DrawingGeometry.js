// Selection is document-local; IDs survive save/reload and undo/redo.
/** `measure(text, size)` gives a text's real width; without a canvas it is estimated. */
export function elementBounds(element, measure = (text, size) => text.length * size * 0.65) {
  if (element.type === "rect" || element.type === "image") return { x: Math.min(element.x, element.x + element.w), y: Math.min(element.y, element.y + element.h), w: Math.abs(element.w), h: Math.abs(element.h) };
  if (element.type === "circle") return { x: element.x - element.r, y: element.y - element.r, w: element.r * 2, h: element.r * 2 };
  if (element.type === "text") return textBounds(element, measure || ((text, size) => text.length * size * 0.65));
  const points = element.points || [1, 2, 3].filter(i => Number.isFinite(element[`x${i}`]) && Number.isFinite(element[`y${i}`])).map(i => ({ x: element[`x${i}`], y: element[`y${i}`] }));
  return boundsOf(points);
}

function boundsOf(points) {
  if (!points.length) return null;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const { x, y } of points) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** Text stands on its (x, y); further lines go below, and `angle` turns it about that point. */
function textBounds({ x, y, text, size = 16, angle = 0 }, measure) {
  const lines = String(text || "").split("\n");
  const box = { x, y: y - size, w: Math.max(...lines.map(line => measure(line, size))), h: size + (lines.length - 1) * size * 1.25 };
  if (!angle) return box;
  const cos = Math.cos(angle), sin = Math.sin(angle);
  return boundsOf([[box.x, box.y], [box.x + box.w, box.y], [box.x + box.w, box.y + box.h], [box.x, box.y + box.h]]
    .map(([px, py]) => ({ x: x + (px - x) * cos - (py - y) * sin, y: y + (px - x) * sin + (py - y) * cos })));
}

export function hitElement(elements, point, tolerance = 6) {
  return [...elements].reverse().find(element => {
    if (element.type === "eraser") return false;
    const box = elementBounds(element);
    return box && point.x >= box.x - tolerance && point.x <= box.x + box.w + tolerance
      && point.y >= box.y - tolerance && point.y <= box.y + box.h + tolerance;
  })?.id ?? null;
}

/** The element moved by (dx, dy): a new object; elements are never changed in place. */
export function movedElement(element, dx, dy) {
  return mapPoints(element, ({ x, y }) => ({ x: x + dx, y: y + dy }));
}

function mapPoints(element, map) {
  const out = { ...element };
  for (const i of ["", 1, 2, 3]) {
    const [kx, ky] = [`x${i}`, `y${i}`];
    if (Number.isFinite(out[kx]) && Number.isFinite(out[ky])) ({ x: out[kx], y: out[ky] } = map({ x: out[kx], y: out[ky] }));
  }
  if (Array.isArray(out.points)) out.points = out.points.map(map);
  return out;
}

/** These keep their proportions; every other shape stretches freely. */
const KEEPS_PROPORTIONS = new Set(["circle", "text", "image"]);
const SMALLEST = 4;

/** The element fitted into `box`. One that keeps its proportions becomes as large as fits, from the box's corner. */
export function resizedElement(element, box) {
  const from = elementBounds(element);
  if (!from) return element;
  let sx = from.w ? box.w / from.w : 1, sy = from.h ? box.h / from.h : 1;
  if (KEEPS_PROPORTIONS.has(element.type)) sx = sy = Math.min(sx, sy);
  const out = mapPoints(element, ({ x, y }) => ({ x: box.x + (x - from.x) * sx, y: box.y + (y - from.y) * sy }));
  if (Number.isFinite(element.w)) out.w = element.w * sx;
  if (Number.isFinite(element.h)) out.h = element.h * sy;
  if (Number.isFinite(element.r)) out.r = element.r * sx;
  if (element.type === "text") out.size = (element.size || 16) * sx;
  return out;
}

export const CORNERS = ["nw", "ne", "se", "sw"];
/** Where a frame's corner is. */
export const cornerOf = ({ x, y, w, h }, corner) => ({ x: corner.endsWith("e") ? x + w : x, y: corner.startsWith("s") ? y + h : y });

/** The box after dragging `corner` by (dx, dy): the opposite corner stays where it is. */
export function draggedBox(element, corner, dx, dy) {
  const from = elementBounds(element), east = corner.endsWith("e"), south = corner.startsWith("s");
  let w = Math.max(SMALLEST, from.w + (east ? dx : -dx)), h = Math.max(SMALLEST, from.h + (south ? dy : -dy));
  if (KEEPS_PROPORTIONS.has(element.type) && from.w && from.h) {
    const scale = Math.max(w / from.w, h / from.h);
    w = from.w * scale; h = from.h * scale;
  }
  return { x: east ? from.x : from.x + from.w - w, y: south ? from.y : from.y + from.h - h, w, h };
}
