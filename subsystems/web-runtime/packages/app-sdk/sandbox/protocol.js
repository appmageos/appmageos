// The per-app socket protocol (app-spec §11.3). Language-neutral: any backend
// that reads and writes these frames on its socket is an AppMageOS app backend; the JS SDK
// (server.js) is one implementation.
//
// Frame: a 4-byte big-endian length, then that many bytes of UTF-8 JSON (the same codec as the
// session transport). One JSON object per frame; `t` is its type.
//
//   host -> app   {t:"hello", v, appId, version}                      first frame on every connection
//                 {t:"call", id, command, input, caller}               run a declared backend command
//                 {t:"cancel", id}                                     the caller gave up on call `id`
//                 {t:"event", topic, data}                             only topics the app subscribed to
//                 {t:"reply", id, ok, result | error:{code,message}}   the answer to an app request
//   app  -> host  {t:"ready", sdk, commands:[name...], topics:[...]}   answer to hello
//                 {t:"reply", id, ok, result | error:{code,message}}   the answer to a call
//                 {t:"request", id, op, args}                          ask the OS (os.call, notify, secrets.*, session.*)
//                 {t:"subscribe", topics:[...]}                        replace the subscribed event topics
export const PROTOCOL_VERSION = 1;
export const MAX_FRAME_BYTES = 4 * 1024 * 1024;

export function encodeFrame(value) {
  const payload = Buffer.from(JSON.stringify(value), "utf8");
  if (payload.length > MAX_FRAME_BYTES) throw Object.assign(new RangeError("Frame exceeds the 4 MB limit"), { code: "PAYLOAD_TOO_LARGE" });
  const frame = Buffer.allocUnsafe(4 + payload.length);
  frame.writeUInt32BE(payload.length, 0);
  payload.copy(frame, 4);
  return frame;
}

export class FrameDecoder {
  constructor(onFrame, { maxBytes = MAX_FRAME_BYTES } = {}) {
    this.onFrame = onFrame;
    this.maxBytes = maxBytes;
    this.buffer = Buffer.alloc(0);
  }

  /** Feeds bytes; calls onFrame(object) per complete frame. Throws on an oversized or non-JSON frame. */
  push(chunk) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : Buffer.from(chunk);
    while (this.buffer.length >= 4) {
      const length = this.buffer.readUInt32BE(0);
      if (length > this.maxBytes) throw Object.assign(new RangeError("Frame exceeds the 4 MB limit"), { code: "PAYLOAD_TOO_LARGE" });
      if (this.buffer.length < 4 + length) return;
      const text = this.buffer.subarray(4, 4 + length).toString("utf8");
      this.buffer = this.buffer.subarray(4 + length);
      const value = JSON.parse(text);
      if (!value || typeof value !== "object" || typeof value.t !== "string") throw Object.assign(new Error("A frame must be a JSON object with a string t"), { code: "INVALID_FRAME" });
      this.onFrame(value);
    }
  }
}

/** Error payload for a reply frame: a code and a message, nothing else (no stack crosses). */
export function errorPayload(error, fallback = "APP_ERROR") {
  const code = typeof error?.code === "string" && /^[A-Z][A-Z0-9_]{1,63}$/u.test(error.code) ? error.code : fallback;
  return { code, message: String(error?.message || error || "Failed").slice(0, 2000) };
}
