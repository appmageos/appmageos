// The Wayland clipboard for the Assistant and apps -- read it, set it, and use its
// history -- through wl-clipboard (wl-paste / wl-copy, which work without focus via the
// compositor's data-control protocol) and cliphist (fed by appmage-clipboard-history.service).
//
// Secrets: a password manager marks what it copies with x-kde-passwordManagerHint. Such a
// clipboard is never returned or stored (the history store skips it: CLIPBOARD_STATE=sensitive).
import os from "node:os";
import { BaseService, childEnvironment } from "../../../../user-session-server/src/runtime-kit/index.js";
import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { usingPlaces } from "../helpers/open-places.js";
import { readUserDirectories } from "../helpers/user-dirs.js";

export const SECRET_HINT = "x-kde-passwordManagerHint";
/** How long a pasted password stays on the clipboard, as password managers do. */
export const SECRET_CLEAR_MS = 30_000;
const TEXT_LIMIT = 20000;
const PREVIEW_LIMIT = 120;
const IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif", "image/bmp"];
const EXTENSIONS = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif", "image/bmp": "bmp" };

/** Run a command; resolve {code, stdout (Buffer), stderr}. `input` is written to stdin. wl-copy forks
 *  a background owner that keeps stdout/stderr open, so completion is the process's own exit. */
export function run(command, args, { env, input = null, timeoutMs = 5000 } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, { env, stdio: ["pipe", "pipe", "pipe"] });
    } catch (error) {
      resolve({ code: -1, stdout: Buffer.alloc(0), stderr: error.message });
      return;
    }
    const out = [];
    let size = 0;
    let stderr = "";
    let done = false;
    const finish = (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(out), stderr: stderr.trim() });
    };
    const timer = setTimeout(() => { child.kill("SIGKILL"); finish(-1); }, timeoutMs);
    child.stdout.on("data", (chunk) => { if (size < 32 * 1024 * 1024) { out.push(chunk); size += chunk.length; } });
    child.stderr.on("data", (chunk) => { stderr = `${stderr}${chunk}`.slice(-2048); });
    child.on("error", (error) => { stderr = error.message; finish(-1); });
    child.on("exit", (code) => setTimeout(() => finish(code), 20));
    child.stdin.on("error", () => {});
    child.stdin.end(input ?? undefined);
  });
}

/** The kind of a clipboard from its MIME types: secret, image, files, text, or empty. */
export function classify(types) {
  const list = (types || []).map((t) => String(t).trim()).filter(Boolean);
  if (!list.length) return { kind: "empty", types: [] };
  if (list.includes(SECRET_HINT)) return { kind: "secret", types: list };
  if (list.includes("text/uri-list")) return { kind: "files", types: list };
  const image = IMAGE_TYPES.find((t) => list.includes(t));
  if (image && !list.some((t) => t.startsWith("text/plain"))) return { kind: "image", type: image, types: list };
  if (list.some((t) => t.startsWith("text/") || t === "UTF8_STRING" || t === "STRING" || t === "TEXT")) return { kind: "text", types: list };
  if (image) return { kind: "image", type: image, types: list };
  return { kind: "other", types: list };
}

/** cliphist list lines ("<id>\t<preview>") as {id, preview}. */
export function parseHistory(text, { query = "", limit = 20 } = {}) {
  const want = String(query || "").toLowerCase();
  const items = [];
  for (const line of String(text || "").split("\n")) {
    const tab = line.indexOf("\t");
    if (tab < 1) continue;
    const id = line.slice(0, tab).trim();
    if (!/^\d+$/u.test(id)) continue;
    const preview = line.slice(tab + 1);
    if (want && !preview.toLowerCase().includes(want)) continue;
    const binary = /^\[\[ binary data/u.exec(preview);
    items.push({ id, preview: preview.slice(0, PREVIEW_LIMIT), kind: binary ? "image" : "text" });
    if (items.length >= limit) break;
  }
  return items;
}

/** file:// URIs from a text/uri-list as paths. */
export function urisToPaths(text) {
  return String(text || "").split(/\r?\n/u).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"))
    .map((l) => (l.startsWith("file://") ? decodeURIComponent(l.slice(7).replace(/^[^/]*/u, "")) : l));
}

export default class ClipboardService extends BaseService {
  constructor(appServer, config = {}) {
    super(appServer, config);
    this.runner = run;
  }

  async initialize() {
    // A session that started before the history unit existed (a live update) starts it now.
    this.runner("systemctl", ["--user", "start", "appmage-clipboard-history.service"], { env: this.env(), timeoutMs: 5000 })
      .then((r) => { if (r.code !== 0) this.log.debug?.("Clipboard history not started", { error: r.stderr }); })
      .catch(() => {});
  }

  /**
   * One history database for the watcher and this service: the session server's XDG_CACHE_HOME is
   * /var/cache/appmage/users/<uid>, the watcher's is ~/.cache, and cliphist follows it (live
   * 2026-12-05: 58 entries kept, "your clipboard history is empty"). appmage-clipboard-store
   * passes the same path.
   */
  historyDb() {
    return ["-db-path", `${process.env.HOME || os.homedir()}/.cache/cliphist/db`];
  }

  env() {
    return childEnvironment({ XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 1000}`, WAYLAND_DISPLAY: process.env.WAYLAND_DISPLAY || "wayland-1" });
  }

  async home() {
    const identity = await this.appServer?.getService?.("OSIdentityService").catch(() => null);
    return identity?.getCurrentUser?.({ allowFallback: true })?.home || process.env.HOME;
  }

  /** The person's Pictures folder from the shared resolver (user-home-persistence.md U2): pasted images go to its Clipboard folder. */
  async picturesFolder() {
    return (await readUserDirectories(await this.home())).pictures;
  }

  async types() {
    const r = await this.runner("wl-paste", ["--list-types"], { env: this.env() });
    if (r.code !== 0) return [];
    return r.stdout.toString("utf8").split("\n").map((t) => t.trim()).filter(Boolean);
  }

  /** What is on the clipboard now: text (bounded), an image saved to a file, or copied files. */
  async read({ saveImageTo = null } = {}) {
    const shape = classify(await this.types());
    if (shape.kind === "empty") return { ok: true, kind: "empty", text: "" };
    if (shape.kind === "secret") return { ok: false, code: "CLIPBOARD_SECRET", kind: "secret", error: "A password manager put a secret on the clipboard; it is not read." };
    if (shape.kind === "files") {
      const r = await this.runner("wl-paste", ["--no-newline", "--type", "text/uri-list"], { env: this.env() });
      return { ok: r.code === 0, kind: "files", paths: urisToPaths(r.stdout.toString("utf8")).slice(0, 100) };
    }
    if (shape.kind === "image") {
      const r = await this.runner("wl-paste", ["--no-newline", "--type", shape.type], { env: this.env(), timeoutMs: 10000 });
      if (r.code !== 0 || !r.stdout.length) return { ok: false, code: "CLIPBOARD_READ_FAILED", error: r.stderr || "No image data" };
      const dir = saveImageTo || path.join(await this.picturesFolder(), "Clipboard");
      await mkdir(dir, { recursive: true });
      const file = path.join(dir, `clipboard-${new Date().toISOString().replace(/[:.]/gu, "-")}.${EXTENSIONS[shape.type] || "img"}`);
      await writeFile(file, r.stdout, { mode: 0o600 });
      return { ok: true, kind: "image", type: shape.type, path: file, bytes: r.stdout.length };
    }
    const r = await this.runner("wl-paste", ["--no-newline", "--type", "text"], { env: this.env() });
    if (r.code !== 0) return { ok: false, code: "CLIPBOARD_READ_FAILED", error: r.stderr || "wl-paste failed" };
    const text = r.stdout.toString("utf8");
    return { ok: true, kind: "text", text: text.slice(0, TEXT_LIMIT), length: text.length, truncated: text.length > TEXT_LIMIT, hasHtml: shape.types.includes("text/html") };
  }

  /**
   * Put text, HTML (with its plain text), an image file, or files (as a file list for pasting in
   * Files or an upload box) on the clipboard, then read it back to confirm.
   */
  async write({ text, html, imagePath, filePaths, secret = false } = {}) {
    const env = this.env();
    let r;
    let expect;
    if (imagePath) {
      const picture = await usingPlaces(async (places) => (await places.file(imagePath)).handle.readFile()).catch((error) => { if (String(error.code).startsWith("PLACE_")) throw error; return null; });
      if (!picture) return { ok: false, code: "NOT_FOUND", error: `No file at ${imagePath}` };
      const ext = path.extname(imagePath).slice(1).toLowerCase();
      const type = Object.entries(EXTENSIONS).find(([, e]) => e === ext || (ext === "jpeg" && e === "jpg"))?.[0];
      if (!type) return { ok: false, code: "NOT_AN_IMAGE", error: "Give a PNG, JPEG, WebP, GIF or BMP picture, or use filePaths to copy the file itself." };
      r = await this.runner("wl-copy", ["--type", type], { env, input: picture, timeoutMs: 10000 });
      expect = { kind: "image" };
    } else if (filePaths?.length) {
      const uris = filePaths.map((p) => `file://${encodeURI(path.resolve(p))}`).join("\r\n");
      r = await this.runner("wl-copy", ["--type", "text/uri-list"], { env, input: `${uris}\r\n` });
      expect = { kind: "files" };
    } else if (typeof html === "string") {
      r = await this.runner("wl-copy", ["--type", "text/html"], { env, input: html });
      expect = { kind: "text" };
    } else if (typeof text === "string") {
      // A secret (a Wallet password) carries the standard password-manager hint, so this
      // history, and any other clipboard manager that honours it, never stores it.
      r = await this.runner("wl-copy", secret ? ["--sensitive"] : [], { env, input: text });
      expect = { kind: secret ? "secret" : "text", text: secret ? undefined : text };
    } else {
      return { ok: false, code: "INVALID_ARGS", error: "Give text, html, imagePath or filePaths." };
    }
    if (r.code !== 0) return { ok: false, code: "CLIPBOARD_WRITE_FAILED", error: r.stderr || "wl-copy failed" };
    const now = classify(await this.types());
    let verified = now.kind === expect.kind;
    if (verified && expect.text !== undefined) {
      const back = await this.runner("wl-paste", ["--no-newline", "--type", "text"], { env });
      verified = back.stdout.toString("utf8") === expect.text;
    }
    return { ok: verified, verified, kind: now.kind, ...(verified ? {} : { code: "NOT_CONFIRMED", error: "The clipboard did not read back as written." }) };
  }

  async clear() {
    const r = await this.runner("wl-copy", ["--clear"], { env: this.env() });
    return { ok: r.code === 0, cleared: r.code === 0 };
  }

  /**
   * A password the Assistant just pasted from the clipboard. Its history entries go
   * (a password manager that set the hint was never stored; one that did not, or a plain copy,
   * was), and the clipboard empties after clearAfterMs unless something newer was copied.
   * The value is compared here only, never returned or logged.
   */
  async forgetSecret(value, { clearAfterMs = SECRET_CLEAR_MS, scan = 50 } = {}) {
    if (typeof value !== "string" || !value) return { ok: false, code: "INVALID_ARGS" };
    const env = this.env();
    let removed = 0;
    const listed = await this.runner("cliphist", [...this.historyDb(), "list"], { env });
    if (listed.code === 0) {
      const lines = listed.stdout.toString("utf8").split("\n").filter((l) => /^\d+\t/u.test(l)).slice(0, scan);
      for (const line of lines) {
        const data = await this.entry(line.split("\t")[0]);
        if (!data || data.toString("utf8").replace(/\r?\n$/u, "") !== value) continue;
        const r = await this.runner("cliphist", [...this.historyDb(), "delete"], { env, input: `${line}\n` });
        if (r.code === 0) removed += 1;
      }
    }
    if (clearAfterMs > 0) {
      clearTimeout(this._secretClearTimer);
      this._secretClearTimer = setTimeout(() => { this.clearIfStill(value).catch(() => {}); }, clearAfterMs);
      this._secretClearTimer.unref?.();
    }
    this.log?.info?.("Pasted secret removed from clipboard history", { removed, clearAfterMs });
    return { ok: true, removed, clearAfterMs };
  }

  /** Empty the clipboard only if it still holds value (the person may have copied something newer). */
  async clearIfStill(value) {
    const now = await this.runner("wl-paste", ["--no-newline", "--type", "text"], { env: this.env() });
    if (now.code !== 0 || now.stdout.toString("utf8") !== value) return { ok: true, cleared: false };
    return this.clear();
  }

  /** Recent clipboard history, newest first; query filters by the text. */
  async history({ query = "", limit = 20 } = {}) {
    const r = await this.runner("cliphist", [...this.historyDb(), "list"], { env: this.env() });
    if (r.code !== 0) return { ok: false, code: "HISTORY_UNAVAILABLE", error: r.stderr || "Clipboard history is not running." };
    const items = parseHistory(r.stdout.toString("utf8"), { query, limit: Math.min(100, limit) });
    return { ok: true, items, shown: items.length };
  }

  async entry(id) {
    const r = await this.runner("cliphist", [...this.historyDb(), "decode", String(id)], { env: this.env() });
    if (r.code !== 0 || !r.stdout.length) return null;
    return r.stdout;
  }

  /** One history entry in full (text), or saved to a file when it is an image. */
  async get({ id }) {
    const data = await this.entry(id);
    if (!data) return { ok: false, code: "NOT_FOUND", error: `No clipboard history entry ${id}.` };
    const png = data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    if (png) {
      const dir = path.join(await this.picturesFolder(), "Clipboard");
      await mkdir(dir, { recursive: true });
      const file = path.join(dir, `clipboard-history-${id}.png`);
      await writeFile(file, data, { mode: 0o600 });
      return { ok: true, id: String(id), kind: "image", path: file };
    }
    const text = data.toString("utf8");
    return { ok: true, id: String(id), kind: "text", text: text.slice(0, TEXT_LIMIT), truncated: text.length > TEXT_LIMIT };
  }

  /** Put a history entry back on the clipboard. */
  async restore({ id }) {
    const data = await this.entry(id);
    if (!data) return { ok: false, code: "NOT_FOUND", error: `No clipboard history entry ${id}.` };
    const r = await this.runner("wl-copy", [], { env: this.env(), input: data, timeoutMs: 10000 });
    if (r.code !== 0) return { ok: false, code: "CLIPBOARD_WRITE_FAILED", error: r.stderr };
    const now = await this.runner("wl-paste", ["--no-newline"], { env: this.env() });
    const verified = now.stdout.equals(data) || now.stdout.toString("utf8") === data.toString("utf8").replace(/\n$/u, "");
    return { ok: verified, verified, id: String(id) };
  }

  /** Remove entries from history: one id, everything matching a query, or all. */
  async forget({ id, query, all = false } = {}) {
    const env = this.env();
    if (all) {
      const r = await this.runner("cliphist", [...this.historyDb(), "wipe"], { env });
      return { ok: r.code === 0, removed: "all" };
    }
    const listed = await this.history({ query: id ? "" : query, limit: 100 });
    if (!listed.ok) return listed;
    const targets = id ? listed.items.filter((i) => i.id === String(id)) : (query ? listed.items : []);
    if (!targets.length) return { ok: false, code: "NOT_FOUND", error: id ? `No clipboard history entry ${id}.` : "Nothing in the history matches." };
    // cliphist delete takes the original "<id>\t<preview>" line; the full list gives it exactly.
    const full = await this.runner("cliphist", [...this.historyDb(), "list"], { env });
    const lines = full.stdout.toString("utf8").split("\n");
    let removed = 0;
    for (const t of targets) {
      const line = lines.find((l) => l.startsWith(`${t.id}\t`));
      if (!line) continue;
      const r = await this.runner("cliphist", [...this.historyDb(), "delete"], { env, input: `${line}\n` });
      if (r.code === 0) removed += 1;
    }
    return { ok: removed === targets.length, removed };
  }
}
