// Paints a drawing's elements on a 2D canvas: the window and every export use the same code, so an
// exported picture is what the person drew. An export covers the whole drawing at its own size,
// wherever the window is scrolled or zoomed to, on the drawing's background, without the grid and
// the selection frame.
import { elementBounds } from "./DrawingGeometry.js";

export const DEFAULT_BACKGROUND = "#121214";
const MARGIN = 20;
/** The largest picture an export makes; a wider drawing is scaled down to fit and the caller told. */
const MAX_SIDE = 16000, MAX_PIXELS = 64_000_000;

const filled = (element) => Boolean(element.fill) && element.fill !== "transparent";
const trace = (ctx, points) => { ctx.beginPath(); points.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y))); };

export function paintArrow(ctx, from, to, { color, width }) {
  const angle = Math.atan2(to.y - from.y, to.x - from.x), head = width * 5;
  trace(ctx, [from, to]);
  ctx.stroke();
  trace(ctx, [to, ...[-1, 1].map((side) => ({ x: to.x - head * Math.cos(angle + (side * Math.PI) / 6), y: to.y - head * Math.sin(angle + (side * Math.PI) / 6) }))]);
  ctx.closePath();
  ctx.fillStyle = color;
  ctx.fill();
}

/** `pictures(src)` gives a decoded picture, or null while there is none: then its place is outlined. */
export function paintElement(ctx, el, pictures = () => null) {
  const width = el.width || 3, color = el.color || "#fff";
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.globalAlpha = el.opacity ?? 1;
  ctx.setLineDash(el.strokeStyle === "dashed" ? [width * 4, width * 2] : el.strokeStyle === "dotted" ? [width, width * 3] : []);
  if (filled(el)) ctx.fillStyle = el.fill;
  switch (el.type) {
    case "path":
    case "eraser":
      if (!el.points?.length) break;
      if (el.type === "eraser") ctx.globalCompositeOperation = "destination-out";
      trace(ctx, el.points);
      ctx.stroke();
      break;
    case "polygon":
      if (!el.points?.length) break;
      trace(ctx, el.points);
      ctx.closePath();
      if (filled(el)) ctx.fill();
      ctx.stroke();
      break;
    case "rect":
      if (filled(el)) ctx.fillRect(el.x, el.y, el.w, el.h);
      ctx.strokeRect(el.x, el.y, el.w, el.h);
      break;
    case "image": {
      const picture = pictures(el.src);
      if (picture) { ctx.drawImage(picture, el.x, el.y, el.w, el.h); break; }
      ctx.strokeStyle = "#8a8a94"; ctx.lineWidth = 1; ctx.setLineDash([6, 4]);
      ctx.strokeRect(el.x, el.y, el.w, el.h);
      break;
    }
    case "circle":
      ctx.beginPath();
      ctx.arc(el.x, el.y, el.r, 0, 2 * Math.PI);
      if (filled(el)) ctx.fill();
      ctx.stroke();
      break;
    case "line":
      trace(ctx, [{ x: el.x1, y: el.y1 }, { x: el.x2, y: el.y2 }]);
      ctx.stroke();
      break;
    case "arrow":
      paintArrow(ctx, { x: el.x1, y: el.y1 }, { x: el.x2, y: el.y2 }, { color, width });
      break;
    case "triangle":
      trace(ctx, [1, 2, 3].map((i) => ({ x: el[`x${i}`], y: el[`y${i}`] })));
      ctx.closePath();
      if (filled(el)) ctx.fill();
      ctx.stroke();
      break;
    case "text": {
      const size = el.size || 16;
      ctx.fillStyle = color;
      ctx.font = `${size}px sans-serif`;
      if (el.angle) { ctx.translate(el.x, el.y); ctx.rotate(el.angle); ctx.translate(-el.x, -el.y); }
      String(el.text ?? "").split("\n").forEach((line, i) => ctx.fillText(line, el.x, el.y + i * size * 1.25));
      break;
    }
    default: // a shape of a newer version stays in the file, unpainted
  }
  ctx.restore();
}

/** The area the drawing covers with its line widths and arrow heads, or null when it shows nothing. */
export function drawingArea(elements, measure = null) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const el of elements) {
    if (el.type === "eraser") continue;
    const box = elementBounds(el, measure);
    if (!box || ![box.x, box.y, box.w, box.h].every(Number.isFinite)) continue;
    const pad = el.type === "text" ? (el.size || 16) * 0.3 : el.type === "arrow" ? (el.width || 3) * 5 : (el.width || 3) / 2;
    x0 = Math.min(x0, box.x - pad); y0 = Math.min(y0, box.y - pad);
    x1 = Math.max(x1, box.x + box.w + pad); y1 = Math.max(y1, box.y + box.h + pad);
  }
  return x1 < x0 ? null : { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** The whole drawing as a picture: { canvas, scale }, or null when there is nothing to show. */
export function renderDrawing({ elements, background = DEFAULT_BACKGROUND, createCanvas, pictures }) {
  const ruler = createCanvas(1, 1).getContext("2d");
  const area = drawingArea(elements, (text, size) => { ruler.font = `${size}px sans-serif`; return ruler.measureText(text).width; });
  if (!area) return null;
  const w = area.w + MARGIN * 2, h = area.h + MARGIN * 2;
  const scale = Math.min(1, MAX_SIDE / w, MAX_SIDE / h, Math.sqrt(MAX_PIXELS / (w * h)));
  const width = Math.max(1, Math.ceil(w * scale)), height = Math.max(1, Math.ceil(h * scale));
  // The elements have their own layer: the eraser takes away what was drawn, not the background.
  const layer = createCanvas(width, height), ctx = layer.getContext("2d");
  ctx.scale(scale, scale);
  ctx.translate(MARGIN - area.x, MARGIN - area.y);
  for (const element of elements) paintElement(ctx, element, pictures);
  const canvas = createCanvas(width, height), out = canvas.getContext("2d");
  out.fillStyle = background;
  out.fillRect(0, 0, width, height);
  out.drawImage(layer, 0, 0);
  return { canvas, scale };
}
