import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

const json = (file) => readFile(file, "utf8").then(JSON.parse).catch(() => null);

/**
 * What a page has recorded so far (docs/usage.md V5), so that a crash or a power cut costs seconds and not the whole
 * voice message. Each recording is a folder: whose chat it belongs to, and its pieces in order. A piece is there
 * completely or not at all; one that is sent again, perhaps longer, takes the place of the first.
 */
export class VoicePieces {
  constructor(baseDir) { this.folder = path.join(baseDir, "recordings"); }

  async _write(id, name, content) {
    const file = path.join(this.folder, id, name);
    await writeFile(`${file}.part`, content, { mode: 0o600, flush: true });
    await rename(`${file}.part`, file);
  }

  /** False when the pieces before this one are not here any more: they were offered to the person meanwhile.
   * @param {{ id: string, conversationId: string, from: number, durationMs: number, data: Buffer }} piece `from`: how many of the page's parts came before it */
  async keep({ id, conversationId, from, durationMs, data }) {
    const folder = path.join(this.folder, id), begun = await json(path.join(folder, "chat.json"));
    if (!begun && from > 0) return false;
    await mkdir(folder, { recursive: true, mode: 0o700 });
    if (!begun) await this._write(id, "chat.json", JSON.stringify({ conversationId }));
    await this._write(id, `${String(from).padStart(6, "0")}-${Math.round(durationMs)}.piece`, data);
    return true;
  }

  /** The finished file, until the message box has it. */
  async finished(id, file) {
    if (await stat(path.join(this.folder, id)).catch(() => null)) await this._write(id, "file.json", JSON.stringify(file));
  }

  end(id) { return rm(path.join(this.folder, id), { recursive: true, force: true }); }

  /** The recordings that did not end, with how long nothing was added to each. */
  async left() {
    const found = [];
    for (const id of await readdir(this.folder).catch(() => [])) {
      const folder = path.join(this.folder, id), chat = await json(path.join(folder, "chat.json")), at = (await stat(folder).catch(() => null))?.mtimeMs;
      if (at) found.push({ id, conversationId: chat?.conversationId || null, file: await json(path.join(folder, "file.json")), quietMs: Math.max(0, Date.now() - at) });
    }
    return found;
  }

  /** Everything that was recorded, as one recording. */
  async read(id) {
    const pieces = new Map(), folder = path.join(this.folder, id);
    for (const name of await readdir(folder)) {
      const [, from, ms] = /^(\d+)-(\d+)\.piece$/u.exec(name) || [];
      if (from && !(pieces.get(Number(from))?.ms > Number(ms))) pieces.set(Number(from), { name, ms: Number(ms) });
    }
    const order = [...pieces.keys()].sort((a, b) => a - b).map((from) => pieces.get(from));
    return { data: Buffer.concat(await Promise.all(order.map(({ name }) => readFile(path.join(folder, name))))), durationMs: order.at(-1)?.ms || 0 };
  }
}
