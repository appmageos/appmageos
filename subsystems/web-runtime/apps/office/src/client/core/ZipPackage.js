import { contractError } from "@appmage/app-sdk";

/**
 * The zip container of an office file (.docx, .xlsx, .odt), changed part by part. A part nobody touches is written
 * back with exactly the bytes it had, so a chart, picture or macro Office knows nothing about survives a save.
 */

const LOCAL = 0x04034b50, CENTRAL = 0x02014b50, END = 0x06054b50;
const MAX_PART_BYTES = 512 * 1024 * 1024;

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let value = n;
  for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value >>> 0;
});

export function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

const damaged = (message) => contractError("DOCUMENT_DAMAGED", message);

async function throughStream(bytes, transform, limit) {
  const reader = new Blob([bytes]).stream().pipeThrough(transform).getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > limit) { await reader.cancel().catch(() => {}); throw contractError("DOCUMENT_TOO_LARGE", "A part of the file is too large"); }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) { out.set(chunk, at); at += chunk.length; }
  return out;
}

export class ZipPackage {
  /** Reads the directory of the archive; parts are unpacked only when asked for. */
  static open(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let end = -1;
    for (let at = bytes.length - 22; at >= 0 && at >= bytes.length - 22 - 0xffff; at -= 1) {
      if (view.getUint32(at, true) === END) { end = at; break; }
    }
    if (end < 0) throw damaged("The end of the archive is missing");
    const count = view.getUint16(end + 10, true);
    let at = view.getUint32(end + 16, true);
    if (count === 0xffff || at === 0xffffffff) throw contractError("DOCUMENT_TOO_LARGE", "Zip64 archives are not supported");
    const zip = new ZipPackage();
    const decoder = new TextDecoder();
    for (let index = 0; index < count; index += 1) {
      if (at + 46 > bytes.length || view.getUint32(at, true) !== CENTRAL) throw damaged("The archive directory is broken");
      const flags = view.getUint16(at + 8, true), method = view.getUint16(at + 10, true);
      const crc = view.getUint32(at + 16, true), packed = view.getUint32(at + 20, true), size = view.getUint32(at + 24, true);
      const nameLength = view.getUint16(at + 28, true), extraLength = view.getUint16(at + 30, true), commentLength = view.getUint16(at + 32, true);
      const offset = view.getUint32(at + 42, true);
      const name = decoder.decode(bytes.subarray(at + 46, at + 46 + nameLength));
      if (flags & 1) throw contractError("DOCUMENT_ENCRYPTED", "The archive is encrypted");
      if (method !== 0 && method !== 8) throw damaged("The archive uses an unknown compression");
      if (offset + 30 > bytes.length || view.getUint32(offset, true) !== LOCAL) throw damaged("A part of the archive is missing");
      const start = offset + 30 + view.getUint16(offset + 26, true) + view.getUint16(offset + 28, true);
      if (start + packed > bytes.length) throw damaged("A part of the archive is cut off");
      if (!name.endsWith("/")) {
        zip.parts.set(name, { method, crc, size, packed: bytes.subarray(start, start + packed), time: view.getUint16(at + 12, true), date: view.getUint16(at + 14, true) });
      }
      at += 46 + nameLength + extraLength + commentLength;
    }
    return zip;
  }

  constructor() { this.parts = new Map(); }

  names() { return [...this.parts.keys()]; }
  has(name) { return this.parts.has(name); }
  remove(name) { this.parts.delete(name); }

  async bytes(name) {
    const part = this.parts.get(name);
    if (!part) return null;
    if (part.data) return part.data;
    let data;
    try {
      data = part.method === 0 ? part.packed : await throughStream(part.packed, new DecompressionStream("deflate-raw"), MAX_PART_BYTES);
    } catch (error) {
      if (error?.code === "DOCUMENT_TOO_LARGE") throw error;
      throw damaged("A part of the archive cannot be unpacked");
    }
    if (data.length !== part.size || crc32(data) !== part.crc) throw damaged("A part of the archive is broken");
    return data;
  }

  async text(name) {
    const data = await this.bytes(name);
    return data ? new TextDecoder().decode(data) : null;
  }

  /** Every part unpacked and checked: a file with one broken part is not opened as if it were whole. */
  async verify() {
    for (const name of this.names()) await this.bytes(name);
  }

  set(name, content) {
    this.parts.set(name, { data: typeof content === "string" ? new TextEncoder().encode(content) : content });
  }

  async toBytes() {
    const encoder = new TextEncoder();
    const files = [];
    for (const [name, part] of this.parts) {
      const entry = part.data
        ? { method: 8, crc: crc32(part.data), size: part.data.length, packed: await throughStream(part.data, new CompressionStream("deflate-raw"), Infinity), time: 0, date: 0x21 }
        : part;
      files.push({ name: encoder.encode(name), ...entry });
    }
    const total = files.reduce((sum, file) => sum + 76 + file.name.length * 2 + file.packed.length, 22);
    const out = new Uint8Array(total);
    const view = new DataView(out.buffer);
    let at = 0;
    const common = (offset, file) => {
      view.setUint16(offset, 20, true);
      view.setUint16(offset + 2, 0x0800, true);   // names are UTF-8
      view.setUint16(offset + 4, file.method, true);
      view.setUint16(offset + 6, file.time, true);
      view.setUint16(offset + 8, file.date, true);
      view.setUint32(offset + 10, file.crc, true);
      view.setUint32(offset + 14, file.packed.length, true);
      view.setUint32(offset + 18, file.size, true);
      view.setUint16(offset + 22, file.name.length, true);
    };
    for (const file of files) {
      file.offset = at;
      view.setUint32(at, LOCAL, true);
      common(at + 4, file);
      out.set(file.name, at + 30);
      out.set(file.packed, at + 30 + file.name.length);
      at += 30 + file.name.length + file.packed.length;
    }
    const directory = at;
    for (const file of files) {
      view.setUint32(at, CENTRAL, true);
      view.setUint16(at + 4, 20, true);
      common(at + 6, file);
      view.setUint32(at + 42, file.offset, true);
      out.set(file.name, at + 46);
      at += 46 + file.name.length;
    }
    view.setUint32(at, END, true);
    view.setUint16(at + 8, files.length, true);
    view.setUint16(at + 10, files.length, true);
    view.setUint32(at + 12, at - directory, true);
    view.setUint32(at + 16, directory, true);
    return out;
  }
}
