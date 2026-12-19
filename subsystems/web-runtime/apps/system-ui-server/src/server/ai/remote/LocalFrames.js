// Length-prefixed JSON frames on the machine agent <-> session device-channel socket:
// a 4-byte big-endian length, then UTF-8 JSON, like the session transport socket.
export const MAX_LOCAL_FRAME = 2 * 1024 * 1024;

export function encodeFrame(message) {
  const body = Buffer.from(JSON.stringify(message));
  if (body.length > MAX_LOCAL_FRAME) throw new RangeError("Local frame too large");
  const out = Buffer.allocUnsafe(4 + body.length);
  out.writeUInt32BE(body.length, 0);
  body.copy(out, 4);
  return out;
}

export class FrameDecoder {
  constructor(onFrame) {
    this.onFrame = onFrame;
    this.buffer = Buffer.alloc(0);
  }

  push(chunk) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : Buffer.from(chunk);
    while (this.buffer.length >= 4) {
      const length = this.buffer.readUInt32BE(0);
      if (length > MAX_LOCAL_FRAME) throw new RangeError("Local frame too large");
      if (this.buffer.length < 4 + length) return;
      const body = this.buffer.subarray(4, 4 + length);
      this.buffer = this.buffer.subarray(4 + length);
      let message;
      try { message = JSON.parse(body.toString("utf8")); } catch { continue; }
      this.onFrame(message);
    }
  }
}
