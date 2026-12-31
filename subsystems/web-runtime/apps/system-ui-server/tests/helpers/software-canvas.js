// A 2D canvas in plain JavaScript, for tests that check the pixels an app really writes. Hard edges,
// no antialiasing: a pixel belongs to a shape when its centre does. Text is a filled block of about
// its size. Covers what our apps use: paths, rects, arcs, strokes with dashes, transforms, alpha,
// "source-over" and "destination-out", drawImage, image data and toBlob (PNG by itself, JPEG and
// WebP through ffmpeg; any other type gives a PNG, as browsers do). `decodePicture` reads the bytes
// back with ffmpeg, so a test sees what another program would.
import { deflateSync } from "node:zlib";
import { spawnSync } from "node:child_process";

const NAMED = { black: "#000000", white: "#ffffff", red: "#ff0000", transparent: "#00000000" };
export function parseColor(text) {
  let hex = String(NAMED[text] || text).trim().toLowerCase();
  const rgb = /^rgba?\(([^)]+)\)$/u.exec(hex);
  if (rgb) { const [r, g, b, a = 1] = rgb[1].split(/[\s,/]+/u).filter(Boolean).map(Number); return [r, g, b, a]; }
  if (/^#[0-9a-f]{3}$/u.test(hex)) hex = `#${[...hex.slice(1)].map((c) => c + c).join("")}`;
  if (!/^#([0-9a-f]{6}|[0-9a-f]{8})$/u.test(hex)) return null;
  const at = (i) => parseInt(hex.slice(i, i + 2), 16);
  return [at(1), at(3), at(5), hex.length === 9 ? at(7) / 255 : 1];
}

const mul = (m, n) => [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3], m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];
const invert = ([a, b, c, d, e, f]) => { const q = a * d - b * c; return [d / q, -b / q, -c / q, a / q, (c * f - d * e) / q, (b * e - a * f) / q]; };

class Context {
  constructor(canvas) { this.canvas = canvas; this.reset(); }
  reset() {
    this.m = [1, 0, 0, 1, 0, 0]; this.stack = []; this.path = [];
    Object.assign(this, { fillStyle: "#000000", strokeStyle: "#000000", lineWidth: 1, globalAlpha: 1, globalCompositeOperation: "source-over", font: "10px sans-serif", filter: "none", lineCap: "butt", lineJoin: "miter", dash: [], imageSmoothingEnabled: true });
  }
  save() { this.stack.push([this.m, this.dash, this.fillStyle, this.strokeStyle, this.lineWidth, this.globalAlpha, this.globalCompositeOperation, this.font, this.filter]); }
  restore() { if (this.stack.length) [this.m, this.dash, this.fillStyle, this.strokeStyle, this.lineWidth, this.globalAlpha, this.globalCompositeOperation, this.font, this.filter] = this.stack.pop(); }
  transform(...n) { this.m = mul(this.m, n); }
  setTransform(...n) { this.m = typeof n[0] === "object" ? [1, 0, 0, 1, 0, 0] : n; }
  resetTransform() { this.m = [1, 0, 0, 1, 0, 0]; }
  translate(x, y) { this.transform(1, 0, 0, 1, x, y); }
  scale(x, y) { this.transform(x, 0, 0, y, 0, 0); }
  rotate(a) { this.transform(Math.cos(a), Math.sin(a), -Math.sin(a), Math.cos(a), 0, 0); }
  setLineDash(d) { this.dash = [...d]; }
  at(x, y) { const m = this.m; return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]; }
  beginPath() { this.path = []; }
  moveTo(x, y) { this.path.push([this.at(x, y)]); }
  lineTo(x, y) { if (!this.path.length) this.moveTo(x, y); else this.path.at(-1).push(this.at(x, y)); }
  closePath() { const p = this.path.at(-1); if (p) p.push(p[0]); }
  rect(x, y, w, h) { this.moveTo(x, y); this.lineTo(x + w, y); this.lineTo(x + w, y + h); this.lineTo(x, y + h); this.closePath(); }
  arc(x, y, r, from, to) { for (let i = 0; i <= 90; i += 1) { const a = from + ((to - from) * i) / 90; const p = [x + r * Math.cos(a), y + r * Math.sin(a)]; if (i) this.lineTo(...p); else this.moveTo(...p); } }

  ellipse(x, y, rx, ry, turn, from, to) { const m = this.m; this.translate(x, y); this.rotate(turn); this.scale(rx || 1e-6, ry || 1e-6); this.arc(0, 0, 1, from, to); this.m = m; }
  paint(x, y, [r, g, b, a]) {
    const { width, height, data } = this.canvas;
    if (x < 0 || y < 0 || x >= width || y >= height) return;
    const i = (y * width + x) * 4;
    const sa = a * this.globalAlpha, da = data[i + 3] / 255;
    if (this.globalCompositeOperation === "destination-out") { data[i + 3] = Math.round(da * (1 - sa) * 255); return; }
    const out = sa + da * (1 - sa);
    if (!out) return;
    [r, g, b].forEach((v, k) => { data[i + k] = Math.round((v * sa + data[i + k] * da * (1 - sa)) / out); });
    data[i + 3] = Math.round(out * 255);
  }
  box(points, pad = 0) {
    const xs = points.map((p) => p[0]).filter(Number.isFinite), ys = points.map((p) => p[1]).filter(Number.isFinite);
    return [Math.max(0, Math.floor(Math.min(...xs) - pad)), Math.max(0, Math.floor(Math.min(...ys) - pad)), Math.min(this.canvas.width - 1, Math.ceil(Math.max(...xs) + pad)), Math.min(this.canvas.height - 1, Math.ceil(Math.max(...ys) + pad))];
  }
  fillPolygons(polygons, style) {
    const color = parseColor(style), points = polygons.flat();
    if (!color || !points.length) return;
    const [x0, y0, x1, y1] = this.box(points);
    for (let y = y0; y <= y1; y += 1) for (let x = x0; x <= x1; x += 1) {
      const px = x + 0.5, py = y + 0.5;
      let winding = 0;
      for (const p of polygons) for (let i = 0; i < p.length; i += 1) {
        const [ax, ay] = p[i], [bx, by] = p[(i + 1) % p.length];
        if ((ay <= py) !== (by <= py) && px < ax + ((py - ay) / (by - ay)) * (bx - ax)) winding += by > ay ? 1 : -1;
      }
      if (winding) this.paint(x, y, color);
    }
  }
  fill() { this.fillPolygons(this.path, this.fillStyle); }
  stroke() {
    const color = parseColor(this.strokeStyle), scale = Math.sqrt(Math.abs(this.m[0] * this.m[3] - this.m[1] * this.m[2]));
    const half = Math.max(0.5, (this.lineWidth * scale) / 2), hit = new Set(), { width } = this.canvas;
    if (!color) return;
    for (const p of this.path) {
      let run = 0;
      for (let i = 0; i + 1 < p.length; i += 1) {
        const [ax, ay] = p[i], [bx, by] = p[i + 1], dx = bx - ax, dy = by - ay, len = Math.hypot(dx, dy);
        if (!Number.isFinite(len)) continue;
        const total = this.dash.reduce((n, v) => n + v * scale, 0);
        const [x0, y0, x1, y1] = this.box([p[i], p[i + 1]], half);
        for (let y = y0; y <= y1; y += 1) for (let x = x0; x <= x1; x += 1) {
          const t = len ? Math.max(0, Math.min(1, ((x + 0.5 - ax) * dx + (y + 0.5 - ay) * dy) / (len * len))) : 0;
          if (Math.hypot(x + 0.5 - ax - t * dx, y + 0.5 - ay - t * dy) > half) continue;
          if (total) { let at = (run + t * len) % total, on = true; for (const d of this.dash) { if (at < d * scale) break; at -= d * scale; on = !on; } if (!on) continue; }
          hit.add(y * width + x);
        }
        run += len;
      }
    }
    for (const i of hit) this.paint(i % width, Math.floor(i / width), color);
  }
  corners(x, y, w, h) { return [this.at(x, y), this.at(x + w, y), this.at(x + w, y + h), this.at(x, y + h)]; }
  fillRect(x, y, w, h) { this.fillPolygons([this.corners(x, y, w, h)], this.fillStyle); }
  strokeRect(x, y, w, h) { const p = this.path; this.path = [[...this.corners(x, y, w, h), this.at(x, y)]]; this.stroke(); this.path = p; }
  clearRect(x, y, w, h) { const { width, height, data } = this.canvas; for (let j = Math.max(0, y | 0); j < Math.min(height, y + h); j += 1) for (let i = Math.max(0, x | 0); i < Math.min(width, x + w); i += 1) data.fill(0, (j * width + i) * 4, (j * width + i) * 4 + 4); }
  size() { return Number(/([\d.]+)px/u.exec(this.font)?.[1]) || 10; }
  measureText(text) { return { width: String(text).length * this.size() * 0.6 }; }
  fillText(text, x, y) { this.fillRect(x, y - this.size() * 0.75, this.measureText(text).width, this.size() * 0.75); }
  createImageData(w, h) { return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }; }
  getImageData(x, y, w, h) {
    const out = this.createImageData(w, h), { width, data } = this.canvas;
    for (let j = 0; j < h; j += 1) for (let i = 0; i < w; i += 1) for (let k = 0; k < 4; k += 1) out.data[(j * w + i) * 4 + k] = data[((y + j) * width + x + i) * 4 + k];
    return out;
  }
  putImageData(image, x, y) { const { width, data } = this.canvas; for (let j = 0; j < image.height; j += 1) for (let i = 0; i < image.width; i += 1) for (let k = 0; k < 4; k += 1) data[((y + j) * width + x + i) * 4 + k] = image.data[(j * image.width + i) * 4 + k]; }
  drawImage(source, ...a) {
    const w = source.naturalWidth || source.width, h = source.naturalHeight || source.height;
    const [sx, sy, sw, sh, dx, dy, dw, dh] = a.length === 2 ? [0, 0, w, h, a[0], a[1], w, h] : a.length === 4 ? [0, 0, w, h, ...a] : a;
    const back = invert(this.m), [x0, y0, x1, y1] = this.box(this.corners(dx, dy, dw, dh));
    for (let y = y0; y <= y1; y += 1) for (let x = x0; x <= x1; x += 1) {
      const px = x + 0.5, py = y + 0.5, ux = back[0] * px + back[2] * py + back[4], uy = back[1] * px + back[3] * py + back[5];
      if (ux < dx || uy < dy || ux >= dx + dw || uy >= dy + dh) continue;
      const i = (Math.min(h - 1, Math.floor(sy + ((uy - dy) / dh) * sh)) * w + Math.min(w - 1, Math.floor(sx + ((ux - dx) / dw) * sw))) * 4;
      const [r, g, b, alpha] = source.data.subarray(i, i + 4);
      if (alpha) this.paint(x, y, [r, g, b, alpha / 255]);
    }
  }
}

export class SoftwareCanvas {
  constructor(width = 300, height = 150) { this.sizeTo(width, height); this.style = {}; this.dataset = {}; }
  sizeTo(w, h) { this._w = Math.max(0, Math.trunc(w)); this._h = Math.max(0, Math.trunc(h)); this.data = new Uint8ClampedArray(this._w * this._h * 4); this._ctx?.reset(); }
  get width() { return this._w; }
  set width(v) { this.sizeTo(v, this._h); }
  get height() { return this._h; }
  set height(v) { this.sizeTo(this._w, v); }
  getContext() { return (this._ctx ||= new Context(this)); }
  addEventListener() {}
  removeEventListener() {}
  setAttribute() {}
  getBoundingClientRect() { return { left: 0, top: 0, width: this._w, height: this._h }; }
  pixel(x, y) { return [...this.data.subarray((y * this._w + x) * 4, (y * this._w + x) * 4 + 4)]; }
  toBlob(done, type = "image/png", quality = 0.92) { const [bytes, real] = encodePicture(this, type, quality); queueMicrotask(() => done(new Blob([bytes], { type: real }))); }
  toDataURL(type = "image/png") { const [bytes, real] = encodePicture(this, type); return `data:${real};base64,${Buffer.from(bytes).toString("base64")}`; }
}

const CRC = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc = (b) => { let c = 0xffffffff; for (const v of b) c = CRC[(c ^ v) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function chunk(name, body) { const b = Buffer.concat([Buffer.from(name), body]), out = Buffer.alloc(8 + body.length + 4); out.writeUInt32BE(body.length); b.copy(out, 4); out.writeUInt32BE(crc(b), 8 + body.length); return out; }
export function encodePng({ width, height, data }) {
  const head = Buffer.alloc(13); head.writeUInt32BE(width); head.writeUInt32BE(height, 4); head.set([8, 6, 0, 0, 0], 8);
  const rows = Buffer.alloc(height * (width * 4 + 1));
  for (let y = 0; y < height; y += 1) Buffer.from(data.buffer, data.byteOffset + y * width * 4, width * 4).copy(rows, y * (width * 4 + 1) + 1);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

function ffmpeg(args, input) {
  const run = spawnSync("ffmpeg", ["-v", "error", ...args, "pipe:1"], { input, maxBuffer: 1 << 28 });
  if (run.status !== 0) throw new Error(`ffmpeg: ${run.stderr}`);
  return run.stdout;
}
export function encodePicture(canvas, type) {
  const png = encodePng(canvas);
  if (type === "image/jpeg") return [ffmpeg(["-f", "png_pipe", "-i", "pipe:0", "-f", "mjpeg", "-q:v", "2", "-pix_fmt", "yuvj444p"], png), type];
  if (type === "image/webp") return [ffmpeg(["-f", "png_pipe", "-i", "pipe:0", "-c:v", "libwebp", "-lossless", "1", "-f", "webp"], png), type];
  return [png, "image/png"];
}

/** What kind of picture these bytes really are, from their first bytes. */
export function pictureKind(bytes) {
  const b = Buffer.from(bytes), text = b.toString("latin1", 0, 12);
  return text.startsWith("\x89PNG") ? "png" : b[0] === 0xff && b[1] === 0xd8 ? "jpeg" : text.startsWith("RIFF") && text.endsWith("WEBP") ? "webp" : text.startsWith("BM") ? "bmp" : text.startsWith("GIF8") ? "gif" : "unknown";
}

/** The picture in these bytes, decoded by ffmpeg: a SoftwareCanvas with the same pixels. */
export function decodePicture(bytes, { width, height } = {}) {
  const input = { png: "png_pipe", jpeg: "jpeg_pipe", webp: "webp_pipe", bmp: "bmp_pipe" }[pictureKind(bytes)];
  if (!input) throw new Error("not a picture");
  const png = ffmpeg(["-noautorotate", "-f", input, "-i", "pipe:0", "-f", "image2", "-c:v", "png", "-pix_fmt", "rgba"], Buffer.from(bytes));
  const canvas = new SoftwareCanvas(png.readUInt32BE(16), png.readUInt32BE(20));
  if (width && (canvas.width !== width || canvas.height !== height)) throw new Error(`picture is ${canvas.width}x${canvas.height}, not ${width}x${height}`);
  canvas.data.set(ffmpeg(["-noautorotate", "-f", input, "-i", "pipe:0", "-f", "rawvideo", "-pix_fmt", "rgba"], Buffer.from(bytes)));
  return canvas;
}
