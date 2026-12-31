const EBML = 0x1a45dfa3, SEGMENT = 0x18538067, CLUSTER = 0x1f43b675, TIMECODE = 0xe7;
/** The longest element header plus an eight-byte clock value. */
const HEADER_MAX = 4 + 8 + 8;

/** An EBML number at `at`: { value, next }, null when it is cut off, or undefined when these bytes are none. */
function number(bytes, at, { keepMark }) {
  if (at >= bytes.length) return null;
  const length = Math.clz32(bytes[at]) - 23;
  if (length > (keepMark ? 4 : 8)) return undefined;
  if (at + length > bytes.length) return null;
  let value = keepMark ? bytes[at] : bytes[at] & (0xff >> length), ones = (bytes[at] | (0xff00 >> length) & 0xff) === 0xff;
  for (let n = 1; n < length; n += 1) { value = value * 256 + bytes[at + n]; ones &&= bytes[at + n] === 0xff; }
  return { value: !keepMark && ones ? Infinity : value, next: at + length };   // all ones: the size is not known
}

/**
 * Lets a recording start at 0. WebKitGTK writes the computer's own clock into a WebM file, so a video begins at the time
 * since the computer was started, and players show that or wait for it. The file goes to the disk in pieces while it is
 * recorded, so the clock is corrected on the way: every cluster's time, less the first one's, in the same number of
 * bytes. Anything that is not the WebM this expects passes through unchanged.
 */
export class WebmClock {
  constructor() {
    this.rest = new Uint8Array(0);   // the start of an element whose header is not complete yet
    this.skip = 0;                   // bytes of the current element still to come
    this.first = null;
    this.started = false;
    this.plain = false;
  }

  /** The next bytes of the file; returns those that are ready, which may be a few less or more. */
  push(piece) {
    if (this.plain) return piece;
    const bytes = new Uint8Array(this.rest.length + piece.length);
    bytes.set(this.rest);
    bytes.set(piece, this.rest.length);
    let at = 0;
    while (at < bytes.length) {
      if (this.skip) { const step = Math.min(this.skip, bytes.length - at); at += step; this.skip -= step; continue; }
      const next = this.element(bytes, at);
      if (next === undefined) { this.plain = true; this.rest = new Uint8Array(0); return bytes; }
      if (next === null) break;
      at = next;
    }
    this.rest = bytes.slice(at);
    return bytes.subarray(0, at);
  }

  /** What is still held back, at the end of the file. */
  end() { const rest = this.rest; this.rest = new Uint8Array(0); return rest; }

  /** Reads one element header and corrects a cluster's time; the position after what was read. */
  element(bytes, at) {
    const id = number(bytes, at, { keepMark: true });
    const size = id && number(bytes, id.next, { keepMark: false });
    if (id === undefined || size === undefined) return undefined;
    if (!id || !size) return bytes.length - at < HEADER_MAX ? null : undefined;
    if (!this.started) {
      if (id.value === SEGMENT) { this.started = true; return size.next; }
      if (id.value !== EBML || size.value > 1024) return undefined;
    }
    if (id.value === CLUSTER) return size.next;
    if (id.value === TIMECODE) {
      const end = size.next + size.value;
      if (size.value < 1 || size.value > 6) return undefined;
      if (end > bytes.length) return null;
      let time = 0;
      for (let n = size.next; n < end; n += 1) time = time * 256 + bytes[n];
      this.first ??= time;
      time = Math.max(0, time - this.first);
      for (let n = end - 1; n >= size.next; n -= 1) { bytes[n] = time % 256; time = Math.floor(time / 256); }
      return end;
    }
    if (size.value === Infinity) return undefined;
    this.skip = size.value;
    return size.next;
  }
}
