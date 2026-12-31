/**
 * Screenshot markup: the annotations on one capture, with undo/redo, and drawing them onto a 2D canvas.
 * All coordinates are image pixels, so the same list renders on screen (scaled by CSS) and into the saved PNG.
 *
 * Kinds: arrow {x,y,x2,y2}, box {x,y,width,height}, highlight {x,y,width,height}, text {x,y,text,size},
 * blur / pixelate {x,y,width,height}, step {x,y} (numbered 1, 2, 3 ... in order), pen {points:[[x,y]...]},
 * crop {x,y,width,height} (the last crop is the saved image's bounds). Every kind may carry a color.
 */
export const MARKUP_KINDS = ["arrow", "box", "highlight", "text", "blur", "pixelate", "step", "pen", "crop"];
export const MARKUP_COLORS = ["#ff3b30", "#ff9500", "#ffcc00", "#34c759", "#0a84ff", "#bf5af2", "#ffffff", "#111111"];
const MAX_ITEMS = 500;

const num = (v, fallback = 0) => (Number.isFinite(Number(v)) ? Number(v) : fallback);

/** A clean annotation, inside the image, or null when it has no area/text. */
export function normalizeAnnotation(input, image = { width: Infinity, height: Infinity }) {
  if (!input || !MARKUP_KINDS.includes(input.kind)) return null;
  const color = MARKUP_COLORS.includes(input.color) || /^#[0-9a-f]{6}$/i.test(String(input.color || "")) ? String(input.color) : MARKUP_COLORS[0];
  const clampX = (v) => Math.max(0, Math.min(image.width, Math.round(num(v))));
  const clampY = (v) => Math.max(0, Math.min(image.height, Math.round(num(v))));
  const rect = () => {
    let x = num(input.x), y = num(input.y), w = num(input.width), h = num(input.height);
    if (w < 0) { x += w; w = -w; }
    if (h < 0) { y += h; h = -h; }
    const x0 = clampX(x), y0 = clampY(y), x1 = clampX(x + w), y1 = clampY(y + h);
    return x1 - x0 >= 2 && y1 - y0 >= 2 ? { x: x0, y: y0, width: x1 - x0, height: y1 - y0 } : null;
  };
  switch (input.kind) {
    case "arrow": {
      const a = { kind: "arrow", color, x: clampX(input.x), y: clampY(input.y), x2: clampX(input.x2), y2: clampY(input.y2), width: Math.max(2, Math.min(24, num(input.lineWidth, 0) || 0)) || null };
      if (Math.hypot(a.x2 - a.x, a.y2 - a.y) < 4) return null;
      if (!a.width) delete a.width;
      return a;
    }
    case "text": {
      const text = String(input.text || "").replace(/\r/g, "").slice(0, 2000);
      if (!text.trim()) return null;
      return { kind: "text", color, x: clampX(input.x), y: clampY(input.y), text, size: Math.max(10, Math.min(200, Math.round(num(input.size, 0)) || 0)) || null };
    }
    case "step":
      return { kind: "step", color, x: clampX(input.x), y: clampY(input.y) };
    case "pen": {
      const points = (Array.isArray(input.points) ? input.points : []).slice(0, 5000).map(p => [clampX(p?.[0]), clampY(p?.[1])]);
      return points.length >= 2 ? { kind: "pen", color, points } : null;
    }
    default: {
      const r = rect();
      return r ? { kind: input.kind, ...(input.kind === "crop" || input.kind === "blur" || input.kind === "pixelate" ? {} : { color }), ...r } : null;
    }
  }
}

const NEEDS = { arrow: ["x", "y", "x2", "y2"], text: ["x", "y", "text"], step: ["x", "y"], pen: ["points"] };

/** Why a described annotation can't be drawn as described, or null. A drag of the pointer never needs this. */
export function markupProblem(input, { width, height }) {
  const missing = (NEEDS[input.kind] || ["x", "y", "width", "height"]).filter((key) => input[key] === undefined);
  if (missing.length) return `${input.kind} needs ${missing.join(", ")}`;
  if (input.color !== undefined && !/^#[0-9a-f]{6}$/iu.test(input.color)) return "The colour is written as #rrggbb";
  const points = input.kind === "pen" ? input.points : [[input.x, input.y], ...(input.kind === "arrow" ? [[input.x2, input.y2]] : [])];
  const inside = ([x, y] = []) => x >= 0 && y >= 0 && x <= width && y <= height;
  return points.every(inside) ? null : `Outside the image, which is ${width} x ${height} pixels`;
}

export class AnnotationStack {
  constructor(image = { width: 0, height: 0 }) {
    this.image = image;
    this.items = [];
    this.undone = [];
  }

  add(input) {
    const item = normalizeAnnotation(input, this.image);
    if (!item) return null;
    if (this.items.length >= MAX_ITEMS) throw Object.assign(new Error("Too many annotations"), { code: "CONTROL_NOT_ACTIONABLE" });
    this.items.push(item);
    this.undone = [];
    return item;
  }

  undo() {
    const item = this.items.pop();
    if (item) this.undone.push(item);
    return item || null;
  }

  redo() {
    const item = this.undone.pop();
    if (item) this.items.push(item);
    return item || null;
  }

  clear() {
    this.items = [];
    this.undone = [];
  }

  /** The saved image's bounds: the last crop, or the whole image. */
  bounds() {
    const crop = [...this.items].reverse().find(item => item.kind === "crop");
    return crop ? { x: crop.x, y: crop.y, width: crop.width, height: crop.height } : { x: 0, y: 0, width: this.image.width, height: this.image.height };
  }

  /** Step numbers in drawing order. */
  stepNumbers() {
    let n = 0;
    return this.items.map(item => (item.kind === "step" ? ++n : null));
  }

  summary() {
    return { count: this.items.length, canRedo: this.undone.length > 0, kinds: this.items.map(item => item.kind), bounds: this.bounds() };
  }
}

/**
 * Draws the capture and its annotations. `offset` shifts everything (the crop origin when exporting). With
 * `showCrop`, a crop is drawn as a dimmed outside and a dashed frame; when exporting the caller sizes the canvas to
 * the crop instead.
 */
export function drawAnnotations(ctx, image, stack, { offset = { x: 0, y: 0 }, showCrop = true, document: doc = globalThis.document } = {}) {
  const W = stack.image.width;
  const H = stack.image.height;
  ctx.save();
  ctx.translate(-offset.x, -offset.y);
  ctx.drawImage(image, 0, 0, W, H);
  const steps = stack.stepNumbers();
  const scale = Math.max(1, Math.min(W, H) / 900);
  stack.items.forEach((item, index) => {
    ctx.save();
    switch (item.kind) {
      case "blur": obscure(ctx, image, item, "blur", doc); break;
      case "pixelate": obscure(ctx, image, item, "pixelate", doc); break;
      case "highlight":
        ctx.globalAlpha = 0.35;
        ctx.fillStyle = item.color;
        ctx.fillRect(item.x, item.y, item.width, item.height);
        break;
      case "box":
        ctx.strokeStyle = item.color;
        ctx.lineWidth = 4 * scale;
        ctx.lineJoin = "round";
        roundRect(ctx, item.x, item.y, item.width, item.height, 6 * scale);
        ctx.stroke();
        break;
      case "arrow": drawArrow(ctx, item, (item.width || 5) * scale); break;
      case "pen":
        ctx.strokeStyle = item.color;
        ctx.lineWidth = 4 * scale;
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
        ctx.beginPath();
        item.points.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
        ctx.stroke();
        break;
      case "text": {
        const size = (item.size || 28) * (item.size ? 1 : scale);
        ctx.font = `600 ${size}px system-ui, sans-serif`;
        ctx.textBaseline = "top";
        ctx.lineJoin = "round";
        ctx.lineWidth = Math.max(3, size / 6);
        ctx.strokeStyle = isLight(item.color) ? "rgba(0,0,0,.75)" : "rgba(255,255,255,.9)";
        ctx.fillStyle = item.color;
        String(item.text).split("\n").forEach((line, i) => {
          ctx.strokeText(line, item.x, item.y + i * size * 1.25);
          ctx.fillText(line, item.x, item.y + i * size * 1.25);
        });
        break;
      }
      case "step": {
        const r = 18 * scale;
        ctx.fillStyle = item.color;
        ctx.beginPath();
        ctx.arc(item.x, item.y, r, 0, Math.PI * 2);
        ctx.fill();
        ctx.lineWidth = 3 * scale;
        ctx.strokeStyle = "#ffffff";
        ctx.stroke();
        ctx.fillStyle = isLight(item.color) ? "#111111" : "#ffffff";
        ctx.font = `700 ${Math.round(r * 1.1)}px system-ui, sans-serif`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(String(steps[index]), item.x, item.y + 1);
        break;
      }
      default: break;
    }
    ctx.restore();
  });
  if (showCrop) {
    const b = stack.bounds();
    if (b.width !== W || b.height !== H) {
      ctx.save();
      ctx.fillStyle = "rgba(0,0,0,.55)";
      ctx.beginPath();
      ctx.rect(0, 0, W, H);
      ctx.rect(b.x, b.y, b.width, b.height);
      ctx.fill("evenodd");
      ctx.setLineDash([10 * scale, 6 * scale]);
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = 2 * scale;
      ctx.strokeRect(b.x, b.y, b.width, b.height);
      ctx.restore();
    }
  }
  ctx.restore();
}

/** Blur or pixelate from the original capture, so text under it can never be read back from the saved PNG. */
function obscure(ctx, image, r, mode, doc) {
  const block = Math.max(6, Math.round(Math.min(r.width, r.height) / 8));
  const small = doc?.createElement ? doc.createElement("canvas") : null;
  if (!small) {
    ctx.fillStyle = "#808080";
    ctx.fillRect(r.x, r.y, r.width, r.height);
    return;
  }
  // Both modes go through a tiny copy first: even a blur keeps no detail finer than a block.
  const factor = mode === "pixelate" ? block : Math.max(4, Math.round(block / 2));
  small.width = Math.max(1, Math.ceil(r.width / factor));
  small.height = Math.max(1, Math.ceil(r.height / factor));
  const s = small.getContext("2d");
  s.imageSmoothingEnabled = true;
  s.drawImage(image, r.x, r.y, r.width, r.height, 0, 0, small.width, small.height);
  ctx.save();
  ctx.beginPath();
  ctx.rect(r.x, r.y, r.width, r.height);
  ctx.clip();
  ctx.imageSmoothingEnabled = mode !== "pixelate";
  if (mode === "blur" && "filter" in ctx) ctx.filter = `blur(${Math.max(2, factor / 2)}px)`;
  ctx.drawImage(small, 0, 0, small.width, small.height, r.x, r.y, r.width, r.height);
  ctx.restore();
}

function drawArrow(ctx, a, width) {
  const angle = Math.atan2(a.y2 - a.y, a.x2 - a.x);
  const head = Math.max(14, width * 3.6);
  ctx.strokeStyle = a.color;
  ctx.fillStyle = a.color;
  ctx.lineWidth = width;
  ctx.lineCap = "round";
  ctx.beginPath();
  ctx.moveTo(a.x, a.y);
  ctx.lineTo(a.x2 - Math.cos(angle) * head * 0.6, a.y2 - Math.sin(angle) * head * 0.6);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(a.x2, a.y2);
  ctx.lineTo(a.x2 - head * Math.cos(angle - Math.PI / 7), a.y2 - head * Math.sin(angle - Math.PI / 7));
  ctx.lineTo(a.x2 - head * Math.cos(angle + Math.PI / 7), a.y2 - head * Math.sin(angle + Math.PI / 7));
  ctx.closePath();
  ctx.fill();
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function isLight(hex) {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(String(hex));
  if (!m) return false;
  const [r, g, b] = m.slice(1).map(v => parseInt(v, 16));
  return 0.299 * r + 0.587 * g + 0.114 * b > 170;
}

/**
 * The dimmer outside a selection: a polygon covering the viewport with the selection cut out (even-odd). An
 * `inset()` clip keeps only the inside, which dimmed the selection instead of the rest of the screen.
 */
export function dimOutside(viewportW, viewportH, x, y, w, h) {
  const px = (v) => `${Math.round(v)}px`;
  return `polygon(evenodd, 0 0, ${px(viewportW)} 0, ${px(viewportW)} ${px(viewportH)}, 0 ${px(viewportH)}, 0 0, ${px(x)} ${px(y)}, ${px(x + w)} ${px(y)}, ${px(x + w)} ${px(y + h)}, ${px(x)} ${px(y + h)}, ${px(x)} ${px(y)})`;
}
