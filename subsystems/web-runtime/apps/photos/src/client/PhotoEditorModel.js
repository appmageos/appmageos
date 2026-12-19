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
  let x = Math.min(start.x, end.x), y = Math.min(start.y, end.y);
  let width = Math.abs(end.x - start.x), height = Math.abs(end.y - start.y);
  if (bounds) {
    x = clamp(x, 0, bounds.width);
    y = clamp(y, 0, bounds.height);
    width = clamp(width, 0, bounds.width - x);
    height = clamp(height, 0, bounds.height - y);
  }
  return { x, y, width, height };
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
