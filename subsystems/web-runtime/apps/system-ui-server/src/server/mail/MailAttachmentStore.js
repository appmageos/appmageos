import { randomUUID } from "node:crypto";
import { access, mkdir, open, readFile, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { BaseClass } from "../../../../user-session-server/src/runtime-kit/index.js";
import { publishStageError, uploadSessions } from "../helpers/upload-sessions.js";

const ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const READ_PIECE_BYTES = 3 * 1024 * 1024;
const OWNER = "mail-attachments";
const NAME = ".name";
const UNUSED_AFTER_MS = 24 * 60 * 60 * 1000;

/** On a file that is attached from its place on this computer: that place. A symbol, so no call can bring one along. */
export const ORIGIN = Symbol("where an attached file comes from");

/**
 * The files of drafts, waiting mails and sent copies. A file is written once, when it is attached; messages
 * hold only { id, filename, contentType, sizeBytes }, so saving a draft while typing never writes its files again
 * and several messages can share one (a forward, a draft that became a sent mail). A file no message names any more is
 * removed by sweep(), a day later at the earliest. Beside each file its first name is kept (`<id>.name`): what a message calls
 * it can be changed later, and the question before it is sent then says both.
 */
export class MailAttachmentStore extends BaseClass {
  constructor({ directory, uploads = uploadSessions } = {}, appServer = null) {
    super(appServer);
    this.directory = directory;
    this.uploads = uploads;
  }

  file(id) {
    if (!ID.test(String(id))) throw Object.assign(new Error("Not an attachment id"), { code: "ATTACHMENT_NOT_FOUND" });
    return path.join(this.directory, id);
  }

  /** A file from the composer arrives in pieces: one RPC message holds at most 16 MiB. */
  async begin({ sizeBytes, maxBytes, filename = "" }) {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const id = randomUUID();
    if (!sizeBytes) { await this.write(id, Buffer.alloc(0), filename); return { id, complete: true }; }
    const upload = await this.uploads.begin({ home: this.directory, resolved: this.file(id), appId: OWNER, maxBytes, expectedBytes: sizeBytes });
    await this._keepName(id, filename);
    return { id, uploadId: upload.uploadId, chunkMaxBytes: upload.chunkMaxBytes };
  }

  append(piece) { return this.uploads.append({ ...piece, appId: OWNER }); }

  async finish({ uploadId, sizeBytes }) {
    const done = await this.uploads.finish({ uploadId, appId: OWNER, expectedBytes: sizeBytes });
    return { id: path.basename(done.filePath), sizeBytes: done.bytes };
  }

  async write(id, bytes, name = "") {
    const target = this.file(id), temporary = `${target}.part`;
    let stage = "parent";
    try {
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      stage = "create";
      const handle = await open(temporary, "w", 0o600);
      try { stage = "write"; await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
      stage = "publish";
      await rename(temporary, target);
      await this._keepName(id, name);
    } catch (error) {
      await unlink(temporary).catch(() => {});
      throw publishStageError(error, stage);
    }
  }

  async _keepName(id, name) {
    if (name) await writeFile(this.file(id) + NAME, String(name), { mode: 0o600 });
  }

  /** The name (or place) a stored file came with, and its size; null when it is not here. Files stored before 0.4 have no name. */
  async origin(id) {
    if (!(await this.has(id))) return null;
    return { name: await readFile(this.file(id) + NAME, "utf8").catch(() => ""), sizeBytes: (await stat(this.file(id))).size };
  }

  async has(id) {
    return ID.test(String(id)) && access(this.file(id)).then(() => true, () => false);
  }

  /** The list as a message keeps it: every file given by content is stored; one whose content is not here is marked `missing`. */
  async keep(attachments = []) {
    const kept = [];
    for (const a of attachments || []) {
      if (!a) continue;
      const about = { filename: a.filename || "attachment", contentType: a.contentType || "application/octet-stream" };
      if (typeof a.dataBase64 === "string") {
        const bytes = Buffer.from(a.dataBase64, "base64"), id = randomUUID();
        await this.write(id, bytes, a[ORIGIN] || about.filename);
        kept.push({ id, ...about, sizeBytes: bytes.length });
      } else if (await this.has(a.id)) kept.push({ id: a.id, ...about, sizeBytes: (await stat(this.file(a.id))).size });
      else kept.push({ ...a, ...about, sizeBytes: a.sizeBytes ?? a.size ?? 0, missing: true });
    }
    return kept;
  }

  /** The same list with the content a provider sends. A file that is not here stops the mail; it is never left out silently. */
  async load(attachments = []) {
    const loaded = [];
    for (const a of attachments || []) {
      if (typeof a.dataBase64 === "string") { loaded.push(a); continue; }
      let bytes = null;
      if (await this.has(a.id)) bytes = await readFile(this.file(a.id));
      if (!bytes) throw Object.assign(new Error(`The attached file is not on this computer: ${a.filename || "attachment"}`), { code: "ATTACHMENT_MISSING", filename: a.filename || "attachment" });
      loaded.push({ filename: a.filename, contentType: a.contentType, size: bytes.length, dataBase64: bytes.toString("base64") });
    }
    return loaded;
  }

  /** A piece of a stored file, for the page that saves or shows it. */
  async read(id, { offset = 0, length = READ_PIECE_BYTES } = {}) {
    if (!(await this.has(id))) throw Object.assign(new Error("The attached file is not on this computer"), { code: "ATTACHMENT_MISSING" });
    const handle = await open(this.file(id), "r");
    try {
      const { size } = await handle.stat();
      const piece = Buffer.alloc(Math.max(0, Math.min(length, size - offset)));
      if (piece.length) await handle.read(piece, 0, piece.length, offset);
      return { sizeBytes: size, offset, contentBase64: piece.toString("base64") };
    } finally { await handle.close(); }
  }

  /** Removes stored files that no message names, once they are a day old (a file being attached has no message yet). */
  async sweep(usedIds, now = Date.now()) {
    let removed = 0;
    for (const name of await readdir(this.directory).catch(() => [])) {
      if (usedIds.has(name.endsWith(NAME) ? name.slice(0, -NAME.length) : name)) continue;
      const file = path.join(this.directory, name);
      const info = await stat(file).catch(() => null);
      if (!info?.isFile() || now - info.mtimeMs < UNUSED_AFTER_MS) continue;
      await unlink(file).then(() => { if (!name.endsWith(NAME)) { removed += 1; return unlink(file + NAME); } return null; }).catch(() => {});
    }
    if (removed) this.log?.info?.("Removed files of deleted mails", { removed });
    return removed;
  }
}
