// Tells what a .excalidraw or .json file really is before Draw opens it. Three answers:
//   { kind: "draw", drawing }                 our own file (also the older one without a header)
//   { kind: "excalidraw", drawing, skipped }  made by Excalidraw: converted into Draw's shapes. It is
//                                             opened as a new unsaved drawing, never saved over the
//                                             original, which holds more than Draw can show.
//   DRAWING_UNREADABLE / DRAWING_NEWER        anything else is refused, not shown as an empty page
//                                             that a Save would then write over the file.
import { contractError } from "@appmage/app-sdk";
import { DEFAULT_BACKGROUND } from "./DrawingRenderer.js";
import { isPictureSource } from "./DrawPictures.js";

export const FORMAT = "appmage-draw";
export const FORMAT_VERSION = 1;
const SHAPES = new Set(["path", "eraser", "polygon", "rect", "circle", "line", "arrow", "triangle", "text"]);
const unreadable = () => contractError("DRAWING_UNREADABLE", "This file is not a drawing Draw can read");

export function writeDrawing({ background, elements }) {
  return JSON.stringify({ type: FORMAT, version: FORMAT_VERSION, background, elements });
}

export function readDrawing(text) {
  if (!String(text ?? "").trim()) return { kind: "draw", drawing: { elements: [] } };   // a new, empty file
  let data;
  try { data = JSON.parse(text); } catch { throw unreadable(); }
  if (!data || typeof data !== "object" || !Array.isArray(data.elements) || !data.elements.every((el) => el && typeof el === "object" && typeof el.type === "string")) throw unreadable();
  if (data.type === "excalidraw") return { kind: "excalidraw", ...fromExcalidraw(data) };
  if (data.type === FORMAT) {
    if (Number(data.version) > FORMAT_VERSION) throw contractError("DRAWING_NEWER", "This drawing was made by a newer version of Draw");
    return { kind: "draw", drawing: data };
  }
  // The older file has no header: it is ours when every shape is.
  if (data.type !== undefined || !data.elements.every((el) => SHAPES.has(el.type))) throw unreadable();
  return { kind: "draw", drawing: data };
}

const num = (value, fallback = 0) => (Number.isFinite(value) ? value : fallback);
const color = (value, fallback) => (typeof value === "string" && value && value !== "transparent" ? value : fallback);

function fromExcalidraw({ elements, appState, files }) {
  const out = [], skipped = {};
  for (const el of elements) {
    if (el.isDeleted) continue;
    const made = convert(el, files);
    if (made.length) out.push(...made);
    else skipped[el.type] = (skipped[el.type] || 0) + 1;
  }
  const background = /^#[0-9a-f]{6}$/iu.test(appState?.viewBackgroundColor) ? appState.viewBackgroundColor : "#ffffff";
  return { drawing: { background: background || DEFAULT_BACKGROUND, elements: out }, skipped };
}

function convert(el, files) {
  const x = num(el.x), y = num(el.y), w = num(el.width), h = num(el.height), angle = num(el.angle);
  const width = Math.max(1, Math.min(160, num(el.strokeWidth, 2)));
  const style = {
    color: color(el.strokeColor, "#1e1e1e"), fill: color(el.backgroundColor, "transparent"), width,
    strokeStyle: ["dashed", "dotted"].includes(el.strokeStyle) ? el.strokeStyle : "solid", opacity: Math.max(0.1, Math.min(1, num(el.opacity, 100) / 100)),
  };
  // Excalidraw turns a shape about the middle of its box.
  const cx = x + w / 2, cy = y + h / 2, cos = Math.cos(angle), sin = Math.sin(angle);
  const turn = (px, py) => ({ x: cx + (px - cx) * cos - (py - cy) * sin, y: cy + (px - cx) * sin + (py - cy) * cos });
  switch (el.type) {
    case "rectangle":
      return angle ? [{ type: "polygon", points: [turn(x, y), turn(x + w, y), turn(x + w, y + h), turn(x, y + h)], ...style }] : [{ type: "rect", x, y, w, h, ...style }];
    case "diamond":
      return [{ type: "polygon", points: [turn(cx, y), turn(x + w, cy), turn(cx, y + h), turn(x, cy)], ...style }];
    case "ellipse":
      if (Math.abs(w - h) < 0.01) return [{ type: "circle", x: cx, y: cy, r: Math.abs(w) / 2, ...style }];
      return [{ type: "polygon", points: Array.from({ length: 72 }, (_, i) => turn(cx + (w / 2) * Math.cos((i * Math.PI) / 36), cy + (h / 2) * Math.sin((i * Math.PI) / 36))), ...style }];
    case "image": {
      const src = files?.[el.fileId]?.dataURL;
      return isPictureSource(src) && !angle && !el.crop ? [{ type: "image", x, y, w, h, src, opacity: style.opacity }] : [];
    }
    case "text": {
      const size = Math.max(1, num(el.fontSize, 20));
      return [{ type: "text", text: String(el.text ?? ""), size, ...turn(x, y + size * 0.925), ...(angle ? { angle } : {}), color: style.color, opacity: style.opacity }];
    }
    case "freedraw":
    case "line":
    case "arrow": {
      const points = (Array.isArray(el.points) ? el.points : []).filter((p) => Array.isArray(p) && p.every(Number.isFinite)).map(([dx, dy]) => turn(x + dx, y + dy));
      if (!points.length) return [];
      if (el.type === "freedraw" || (el.type === "line" && points.length !== 2)) {
        const [first, last] = [points[0], points.at(-1)];
        const closed = points.length > 3 && Math.hypot(first.x - last.x, first.y - last.y) < 1;
        return [{ type: closed && style.fill !== "transparent" ? "polygon" : "path", points, ...style }];
      }
      if (points.length < 2) return [];
      const [from, to] = [points.at(-2), points.at(-1)];
      const segment = (type, a, b) => ({ type, x1: a.x, y1: a.y, x2: b.x, y2: b.y, ...style });
      if (el.type === "line") return [segment("line", from, to)];
      return [
        ...(points.length > 2 ? [{ type: "path", points: points.slice(0, -1), ...style }] : []),
        segment(el.endArrowhead === null ? "line" : "arrow", from, to),
        ...(el.startArrowhead ? [segment("arrow", points[1], points[0])] : []),
      ];
    }
    default: return [];
  }
}
