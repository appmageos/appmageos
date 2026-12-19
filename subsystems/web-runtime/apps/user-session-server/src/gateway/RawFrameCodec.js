const HEADER_BYTES = 4;
export const MAX_FRAME_BYTES = 16 * 1024 * 1024;

export function encodeFrame(value) {
  const payload = Buffer.from(typeof value === "string" ? value : JSON.stringify(value));
  if (payload.length > MAX_FRAME_BYTES) throw new RangeError("Transport frame exceeds maximum size");
  const frame = Buffer.allocUnsafe(HEADER_BYTES + payload.length);
  frame.writeUInt32BE(payload.length, 0);
  payload.copy(frame, HEADER_BYTES);
  return frame;
}

export class RawFrameDecoder {
  constructor(onFrame, { maxBytes = MAX_FRAME_BYTES } = {}) {
    this.onFrame = onFrame;
    this.maxBytes = maxBytes;
    this.buffer = Buffer.alloc(0);
  }

  push(chunk) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : Buffer.from(chunk);
    while (this.buffer.length >= HEADER_BYTES) {
      const length = this.buffer.readUInt32BE(0);
      if (length > this.maxBytes) throw new RangeError("Transport frame exceeds maximum size");
      if (this.buffer.length < HEADER_BYTES + length) return;
      const payload = this.buffer.subarray(HEADER_BYTES, HEADER_BYTES + length);
      this.buffer = this.buffer.subarray(HEADER_BYTES + length);
      this.onFrame(payload.toString("utf8"));
    }
  }
}
