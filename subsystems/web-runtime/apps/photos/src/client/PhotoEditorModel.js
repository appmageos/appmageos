export const PHOTO_HISTORY_ENTRY_LIMIT = 64;
export const PHOTO_HISTORY_BYTE_LIMIT = 128 * 1024 * 1024;

export function clamp(value, minimum, maximum) {
  return Math.min(maximum, Math.max(minimum, Number(value) || 0));
}

export function fitTransform(viewWidth, viewHeight, documentWidth, documentHeight, mode = "fit") {
  if (![viewWidth, viewHeight, documentWidth, documentHeight].every(value => Number(value) > 0)) {
    return { scale: 1, x: 0, y: 0 };
  }
  const contain = Math.min(viewWidth / documentWidth, viewHeight / documentHeight);
  const cover = Math.max(viewWidth / documentWidth, viewHeight / documentHeight);
  const scale = mode === "fill" ? cover : mode === "actual" ? 1 : contain;
  return {
    scale,
    x: (viewWidth - documentWidth * scale) / 2,
    y: (viewHeight - documentHeight * scale) / 2
  };
}

export function viewportToDocument(point, transform) {
  const scale = Math.max(0.0001, Number(transform?.scale) || 1);
  return {
    x: (Number(point?.x) - (Number(transform?.x) || 0)) / scale,
    y: (Number(point?.y) - (Number(transform?.y) || 0)) / scale
  };
}

export function normalizedRect(start, end, bounds = null) {
  // Both corners are brought inside first: a drag that begins outside keeps only what it covers.
  const inside = (point) => (bounds ? { x: clamp(point.x, 0, bounds.width), y: clamp(point.y, 0, bounds.height) } : point);
  const from = inside(start), to = inside(end);
  return { x: Math.min(from.x, to.x), y: Math.min(from.y, to.y), width: Math.abs(to.x - from.x), height: Math.abs(to.y - from.y) };
}

export function adjustmentFilter(adjustments = {}) {
  const brightness = clamp(adjustments.brightness ?? 100, 0, 200);
  const contrast = clamp(adjustments.contrast ?? 100, 0, 200);
  const saturation = clamp(adjustments.saturation ?? 100, 0, 200);
  const grayscale = clamp(adjustments.grayscale ?? 0, 0, 100);
  const sepia = clamp(adjustments.sepia ?? 0, 0, 100);
  const blur = clamp(adjustments.blur ?? 0, 0, 20);
  const hue = clamp(adjustments.hue ?? 0, -180, 180);
  return `brightness(${brightness}%) contrast(${contrast}%) saturate(${saturation}%) grayscale(${grayscale}%) sepia(${sepia}%) blur(${blur}px) hue-rotate(${hue}deg)`;
}

/** One 3x3 colour step of the CSS filter functions, written as rows. */
const saturate = (s, [r, g, b] = [0.213, 0.715, 0.072]) => [r + (1 - r) * s, g - g * s, b - b * s, r - r * s, g + (1 - g) * s, b - b * s, r - r * s, g - g * s, b + (1 - b) * s];
const sepiaRows = (s) => [0.393 + 0.607 * s, 0.769 - 0.769 * s, 0.189 - 0.189 * s, 0.349 - 0.349 * s, 0.686 + 0.314 * s, 0.168 - 0.168 * s, 0.272 - 0.272 * s, 0.534 - 0.534 * s, 0.131 + 0.869 * s];
const hueRows = (degrees) => {
  const c = Math.cos((degrees * Math.PI) / 180), s = Math.sin((degrees * Math.PI) / 180);
  return [0.213 + c * 0.787 - s * 0.213, 0.715 - c * 0.715 - s * 0.715, 0.072 - c * 0.072 + s * 0.928,
    0.213 - c * 0.213 + s * 0.143, 0.715 + c * 0.285 + s * 0.14, 0.072 - c * 0.072 - s * 0.283,
    0.213 - c * 0.213 - s * 0.787, 0.715 - c * 0.715 + s * 0.715, 0.072 + c * 0.928 + s * 0.072];
};

function colourSteps(data, steps) {
  if (!steps.length) return;
  const limit = (v) => (v < 0 ? 0 : v > 255 ? 255 : v);
  for (let i = 0; i < data.length; i += 4) {
    let r = data[i], g = data[i + 1], b = data[i + 2];
    for (const { rows, scale, offset } of steps) {
      if (rows) [r, g, b] = [limit(rows[0] * r + rows[1] * g + rows[2] * b), limit(rows[3] * r + rows[4] * g + rows[5] * b), limit(rows[6] * r + rows[7] * g + rows[8] * b)];
      else { r = limit(r * scale + offset); g = limit(g * scale + offset); b = limit(b * scale + offset); }
    }
    data[i] = r; data[i + 1] = g; data[i + 2] = b;
  }
}

/** One box blur along lines `step` apart in memory; past the edge the edge pixel goes on, so no border fades. */
function boxBlur(data, lines, lineStep, length, step, radius) {
  const line = new Uint8ClampedArray(length * 4), span = radius * 2 + 1, last = length - 1;
  for (let n = 0; n < lines; n += 1) {
    const start = n * lineStep;
    for (let i = 0; i < length; i += 1) for (let k = 0; k < 4; k += 1) line[i * 4 + k] = data[start + i * step + k];
    for (let k = 0; k < 4; k += 1) {
      let sum = 0;
      for (let i = -radius; i <= radius; i += 1) sum += line[Math.min(last, Math.max(0, i)) * 4 + k];
      for (let i = 0; i < length; i += 1) {
        data[start + i * step + k] = sum / span;
        sum += line[Math.min(last, i + radius + 1) * 4 + k] - line[Math.max(0, i - radius) * 4 + k];
      }
    }
  }
}

function blurPixels({ width, height, data }, deviation) {
  const radius = Math.max(1, Math.round((deviation * 3 * Math.sqrt(2 * Math.PI)) / 8));
  for (let i = 0; i < data.length; i += 4) for (let k = 0; k < 3; k += 1) data[i + k] = (data[i + k] * data[i + 3]) / 255;
  for (let pass = 0; pass < 3; pass += 1) {
    boxBlur(data, height, width * 4, width, 4, radius);
    boxBlur(data, width, 4, height, width * 4, radius);
  }
  for (let i = 0; i < data.length; i += 4) if (data[i + 3]) for (let k = 0; k < 3; k += 1) data[i + k] = (data[i + k] * 255) / data[i + 3];
}

/**
 * The adjustments on the pixels themselves, in the order of adjustmentFilter(). A saved picture is
 * made this way because a canvas ignores `filter` where the engine has none, and that loses the
 * adjustments without a word. False when there is nothing to change.
 */
export function adjustPixels(image, adjustments = {}) {
  const value = (key, neutral, low, high) => clamp(adjustments[key] ?? neutral, low, high);
  const brightness = value("brightness", 100, 0, 200) / 100, contrast = value("contrast", 100, 0, 200) / 100, saturation = value("saturation", 100, 0, 200) / 100;
  const grayscale = value("grayscale", 0, 0, 100) / 100, sepia = value("sepia", 0, 0, 100) / 100, blur = value("blur", 0, 0, 20), hue = value("hue", 0, -180, 180);
  const before = [
    brightness !== 1 && { scale: brightness, offset: 0 },
    contrast !== 1 && { scale: contrast, offset: 127.5 * (1 - contrast) },
    saturation !== 1 && { rows: saturate(saturation) },
    grayscale && { rows: saturate(1 - grayscale, [0.2126, 0.7152, 0.0722]) },
    sepia && { rows: sepiaRows(1 - sepia) },
  ].filter(Boolean);
  if (!before.length && !blur && !hue) return false;
  colourSteps(image.data, before);
  if (blur) blurPixels(image, blur);
  if (hue) colourSteps(image.data, [{ rows: hueRows(hue) }]);
  return true;
}

export class BoundedPhotoHistory {
  constructor({ entryLimit = PHOTO_HISTORY_ENTRY_LIMIT, byteLimit = PHOTO_HISTORY_BYTE_LIMIT } = {}) {
    this.entryLimit = Math.max(1, entryLimit);
    this.byteLimit = Math.max(1, byteLimit);
    this.undoEntries = [];
    this.redoEntries = [];
    this.bytes = 0;
  }

  push(entry) {
    if (!entry || typeof entry.undo !== "function" || typeof entry.redo !== "function") return false;
    const normalized = { ...entry, bytes: Math.max(0, Number(entry.bytes) || 0) };
    this.redoEntries = [];
    this.undoEntries.push(normalized);
    this.bytes += normalized.bytes;
    while (this.undoEntries.length > this.entryLimit || (this.bytes > this.byteLimit && this.undoEntries.length > 1)) {
      this.bytes -= this.undoEntries.shift().bytes;
    }
    return true;
  }

  undo() {
    const entry = this.undoEntries.pop();
    if (!entry) return false;
    entry.undo();
    this.bytes -= entry.bytes;
    this.redoEntries.push(entry);
    return true;
  }

  redo() {
    const entry = this.redoEntries.pop();
    if (!entry) return false;
    entry.redo();
    this.undoEntries.push(entry);
    this.bytes += entry.bytes;
    return true;
  }

  clear() {
    this.undoEntries = [];
    this.redoEntries = [];
    this.bytes = 0;
  }

  get canUndo() { return this.undoEntries.length > 0; }
  get canRedo() { return this.redoEntries.length > 0; }
}

export function floodFill(imageData, startX, startY, replacement) {
  const { width, height, data } = imageData;
  const x = Math.floor(startX), y = Math.floor(startY);
  if (x < 0 || y < 0 || x >= width || y >= height) return imageData;
  const index = (y * width + x) * 4;
  const target = [data[index], data[index + 1], data[index + 2], data[index + 3]];
  if (target.every((value, channel) => value === replacement[channel])) return imageData;
  const matches = offset => target.every((value, channel) => data[offset + channel] === value);
  const stack = [[x, y]];
  while (stack.length) {
    const [px, py] = stack.pop();
    const offset = (py * width + px) * 4;
    if (!matches(offset)) continue;
    for (let channel = 0; channel < 4; channel += 1) data[offset + channel] = replacement[channel];
    if (px > 0) stack.push([px - 1, py]);
    if (px + 1 < width) stack.push([px + 1, py]);
    if (py > 0) stack.push([px, py - 1]);
    if (py + 1 < height) stack.push([px, py + 1]);
  }
  return imageData;
}
