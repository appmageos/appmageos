import { open, readFile } from "node:fs/promises";

/**
 * A PDF with one scanned picture per page, each page as large as its picture was on paper. The pictures go in as they
 * are: a JPEG's bytes, or the compressed rows of a PNG (gray or colour, not interlaced, as scanners' tools write them).
 */
const unreadable = message => Object.assign(new Error(message), { code: "PAGE_UNREADABLE" });
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function jpegPicture(bytes) {
  for (let at = 2; at + 9 < bytes.length;) {
    if (bytes[at] !== 0xff) break;
    const marker = bytes[at + 1];
    if (marker === 0xff) { at += 1; continue; }
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      const channels = bytes[at + 9];
      if (![1, 3].includes(channels) || !(bytes.at(-2) === 0xff && bytes.at(-1) === 0xd9)) break;
      return { width: bytes.readUInt16BE(at + 7), height: bytes.readUInt16BE(at + 5), channels, bits: bytes[at + 4], filter: "/DCTDecode", data: bytes };
    }
    at += 2 + bytes.readUInt16BE(at + 2);
  }
  throw unreadable("The scanned page is not a complete JPEG picture");
}

function pngPicture(bytes) {
  let header = null, ended = false; const rows = [];
  for (let at = 8; at + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(at), type = bytes.toString("latin1", at + 4, at + 8), body = bytes.subarray(at + 8, at + 8 + length);
    if (body.length < length) break;
    if (type === "IHDR") header = { width: body.readUInt32BE(0), height: body.readUInt32BE(4), bits: body[8], colour: body[9], interlaced: body[12] };
    if (type === "IDAT") rows.push(body);
    if (type === "IEND") { ended = true; break; }
    at += 12 + length;
  }
  if (!ended || !header || !rows.length || header.interlaced || ![0, 2].includes(header.colour)) throw unreadable("The scanned page is not a complete PNG picture");
  const { width, height, bits, colour } = header, channels = colour === 2 ? 3 : 1;
  return { width, height, bits, channels, filter: "/FlateDecode", data: Buffer.concat(rows),
    params: `/DecodeParms << /Predictor 15 /Colors ${channels} /BitsPerComponent ${bits} /Columns ${width} >> ` };
}

/** What a scanned file is; throws PAGE_UNREADABLE for one that is empty, cut off or something else. */
export function readPicture(bytes) {
  const picture = bytes.subarray(0, 8).equals(PNG_SIGNATURE) ? pngPicture(bytes) : bytes[0] === 0xff && bytes[1] === 0xd8 ? jpegPicture(bytes) : null;
  if (!picture?.width || !picture.height) throw unreadable("The scanned page is not a picture");
  return picture;
}

/** Writes a new file (it must not exist) and waits until it is on the disk. `pages`: [{ file, dpi }]. */
export async function writeImagePdf(target, pages) {
  const out = await open(target, "wx", 0o600);
  let at = 0; const offsets = [];
  const write = async part => { const bytes = Buffer.from(part, "latin1"); await out.appendFile(Buffer.isBuffer(part) ? part : bytes); at += Buffer.isBuffer(part) ? part.length : bytes.length; };
  const object = async (number, head, data) => {
    offsets[number] = at;
    await write(`${number} 0 obj\n${head}\n`);
    if (data) { await write("stream\n"); await write(data); await write("\nendstream\n"); }
    await write("endobj\n");
  };
  try {
    await write("%PDF-1.5\n%\xe2\xe3\xcf\xd3\n");
    await object(1, "<< /Type /Catalog /Pages 2 0 R >>");
    await object(2, `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_page, index) => `${3 + index * 3} 0 R`).join(" ")}] >>`);
    for (const [index, page] of pages.entries()) {
      const picture = readPicture(await readFile(page.file)), number = 3 + index * 3;
      const [wide, high] = [picture.width, picture.height].map(pixels => (pixels * 72 / page.dpi).toFixed(2));
      const drawing = Buffer.from(`q ${wide} 0 0 ${high} 0 0 cm /Page Do Q`);
      await object(number, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${wide} ${high}] /Resources << /XObject << /Page ${number + 2} 0 R >> >> /Contents ${number + 1} 0 R >>`);
      await object(number + 1, `<< /Length ${drawing.length} >>`, drawing);
      await object(number + 2, `<< /Type /XObject /Subtype /Image /Width ${picture.width} /Height ${picture.height} /ColorSpace /${picture.channels === 3 ? "DeviceRGB" : "DeviceGray"} /BitsPerComponent ${picture.bits} /Filter ${picture.filter} ${picture.params || ""}/Length ${picture.data.length} >>`, picture.data);
    }
    const table = at;
    await write(`xref\n0 ${offsets.length}\n0000000000 65535 f \n${offsets.slice(1).map(offset => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}`);
    await write(`trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${table}\n%%EOF\n`);
    await out.sync();
  } finally { await out.close(); }
}
