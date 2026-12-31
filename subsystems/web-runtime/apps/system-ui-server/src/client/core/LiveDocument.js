import { Logger } from "./Logger.js";

/**
 * Live documents: one shared way for every editing app (Text Editor, Office, ...) to keep an open document in step with
 * its file while the person, the Assistant or another program changes it.
 *
 *  - `LiveDocumentWatch` watches the parent folder of every open file through the existing server watcher
 *    (FileManagerRpc.watchDirectory, chokidar/inotify in the session server) and also listens for the Assistant's own
 *    "document-file-written" notice. When the bytes of an open file differ from what the app last loaded or saved,
 *    it calls the app once per change, in order, with the new content.
 *  - `mergeText` is a line-based three-way merge (base = last loaded/saved, mine = buffer, theirs = disk): edits that do not
 *    overlap both survive; overlapping ones are reported as a conflict instead of being guessed.
 *  - `textChanges` turns "old text -> new text" into the smallest list of {from, to, insert} edits, so an editor applies a
 *    reload as a normal transaction: cursor, selection and scroll are mapped, not reset, and one undo step reverts it.
 *  - `flashRects` and `createChangeBar` are the shared visual parts (brief highlight of changed text; the "changed on
 *    disk" bar with Reload / Keep mine / Compare).
 *
 * Everything here is asynchronous on the I/O side and never touches the file system itself; reads go through the app.
 */

const DP_LIMIT = 4_000_000;   // cells of the LCS table for the changed middle; larger middles become one hunk

/** Lines with their terminators, so joining them gives back the exact text. */
export function splitLines(text) {
  const value = String(text ?? "");
  if (!value) return [];
  return value.match(/[^\n]*\n|[^\n]+$/gu) || [];
}

/**
 * Line hunks turning `a` into `b`: [{ start, end, lines }] where [start, end) are line indices of `a` replaced by `lines`.
 * Common prefix and suffix are trimmed first; the middle uses an LCS table when small enough, else one hunk.
 */
export function diffLines(aText, bText) {
  const a = splitLines(aText), b = splitLines(bText);
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const am = a.slice(pre, a.length - suf), bm = b.slice(pre, b.length - suf);
  if (!am.length && !bm.length) return [];
  if (!am.length || !bm.length || am.length * bm.length > DP_LIMIT) return [{ start: pre, end: pre + am.length, lines: bm }];
  const n = am.length, m = bm.length, w = m + 1;
  const table = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      table[i * w + j] = am[i] === bm[j] ? table[(i + 1) * w + j + 1] + 1 : Math.max(table[(i + 1) * w + j], table[i * w + j + 1]);
    }
  }
  const hunks = [];
  let i = 0, j = 0, open = null;
  const flush = () => { if (open) { hunks.push(open); open = null; } };
  while (i < n || j < m) {
    if (i < n && j < m && am[i] === bm[j]) { flush(); i++; j++; continue; }
    if (!open) open = { start: pre + i, end: pre + i, lines: [] };
    if (j < m && (i >= n || table[i * w + j + 1] >= table[(i + 1) * w + j])) { open.lines.push(bm[j]); j++; }
    else { i++; open.end = pre + i; }
  }
  flush();
  return hunks;
}

const sameHunk = (x, y) => x.start === y.start && x.end === y.end && x.lines.join("") === y.lines.join("");

/** Two hunks touch the same base lines (or insert at the same point), so their order or result cannot be decided. */
function overlaps(x, y) {
  if (x.start === x.end && y.start === y.end) return x.start === y.start;
  if (x.start === x.end) return x.start > y.start && x.start < y.end;
  if (y.start === y.end) return y.start > x.start && y.start < x.end;
  return x.start < y.end && y.start < x.end;
}

/**
 * Three-way merge. Returns { ok: true, text } when every change of `mine` and of `theirs` against `base` can be kept
 * (identical changes count once), or { ok: false, reason: "overlap" } when two different changes touch the same lines.
 */
export function mergeText(base, mine, theirs) {
  if (mine === theirs) return { ok: true, text: mine };
  if (mine === base) return { ok: true, text: theirs };
  if (theirs === base) return { ok: true, text: mine };
  const ours = diffLines(base, mine), others = diffLines(base, theirs);
  const all = [];
  for (const hunk of ours) all.push(hunk);
  for (const hunk of others) {
    const twin = ours.find(item => sameHunk(item, hunk));
    if (twin) continue;
    if (ours.some(item => overlaps(item, hunk))) return { ok: false, reason: "overlap" };
    all.push(hunk);
  }
  // insertions at a point sort before a replacement starting there; stable otherwise
  all.sort((x, y) => x.start - y.start || (x.end - x.start) - (y.end - y.start));
  const lines = splitLines(base);
  const out = [];
  let at = 0;
  for (const hunk of all) {
    out.push(...lines.slice(at, hunk.start), ...hunk.lines);
    at = hunk.end;
  }
  out.push(...lines.slice(at));
  return { ok: true, text: out.join("") };
}

/**
 * The smallest character edits turning `before` into `after`, in `before` coordinates, sorted, non-overlapping:
 * [{ from, to, insert }]. Each line hunk is narrowed to the characters that really changed.
 */
export function textChanges(before, after) {
  const a = String(before ?? ""), b = String(after ?? "");
  if (a === b) return [];
  const lines = splitLines(a);
  const offsets = [0];
  for (const line of lines) offsets.push(offsets[offsets.length - 1] + line.length);
  const changes = [];
  for (const hunk of diffLines(a, b)) {
    let from = offsets[hunk.start], to = offsets[hunk.end];
    let insert = hunk.lines.join("");
    let p = 0;
    while (p < insert.length && from + p < to && a[from + p] === insert[p]) p++;
    let s = 0;
    while (s < insert.length - p && s < to - from - p && a[to - 1 - s] === insert[insert.length - 1 - s]) s++;
    changes.push({ from: from + p, to: to - s, insert: insert.slice(p, insert.length - s) });
  }
  return changes;
}

/** Where each change lands in the NEW text: [{ from, to }] (deletions give an empty range at their position). */
export function changedRanges(changes) {
  let delta = 0;
  return changes.map(change => {
    const from = change.from + delta;
    delta += change.insert.length - (change.to - change.from);
    return { from, to: from + change.insert.length };
  });
}

/**
 * A brief highlight over screen rectangles (viewport coordinates, e.g. from getBoundingClientRect or an editor's
 * coordsAtPos), drawn in an overlay inside `host` so the editor's own DOM is never touched. Fades out, then removes itself.
 */
export function flashRects(host, rects, { className = "live-doc-flash", durationMs = 1600 } = {}) {
  if (!host?.ownerDocument || !Array.isArray(rects) || !rects.length) return null;
  const doc = host.ownerDocument;
  const box = host.getBoundingClientRect();
  const layer = doc.createElement("div");
  layer.className = `${className}-layer`;
  layer.setAttribute("aria-hidden", "true");
  Object.assign(layer.style, { position: "absolute", inset: "0", pointerEvents: "none", overflow: "hidden", zIndex: "5" });
  for (const rect of rects.slice(0, 200)) {
    if (!rect || !(rect.bottom > rect.top)) continue;
    const mark = doc.createElement("div");
    mark.className = className;
    Object.assign(mark.style, {
      position: "absolute",
      left: `${Math.max(0, rect.left - box.left)}px`,
      top: `${rect.top - box.top + host.scrollTop}px`,
      width: `${Math.max(4, (rect.right ?? box.right) - rect.left)}px`,
      height: `${rect.bottom - rect.top}px`,
      animationDuration: `${durationMs}ms`
    });
    layer.appendChild(mark);
  }
  if (getComputedStyleSafe(host)?.position === "static") host.style.position = "relative";
  host.appendChild(layer);
  setTimeout(() => layer.remove(), durationMs + 50);
  return layer;
}

function getComputedStyleSafe(element) {
  try { return element.ownerDocument.defaultView.getComputedStyle(element); } catch { return null; }
}

/** Shared CSS for the highlight and the change bar; apps add it once with applyStyles. */
export const LIVE_DOCUMENT_STYLES = `
  @keyframes live-doc-flash { 0% { opacity: 0.55; } 70% { opacity: 0.35; } 100% { opacity: 0; } }
  .live-doc-flash { background: var(--os-accent, var(--bs-primary, #4f8cff)); border-radius: 3px; opacity: 0;
    animation-name: live-doc-flash; animation-timing-function: ease-out; animation-fill-mode: forwards; mix-blend-mode: normal; }
  @media (prefers-reduced-motion: reduce) { .live-doc-flash { animation-name: none; opacity: 0.25; } }
  .live-doc-bar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 6px 12px;
    background: color-mix(in srgb, var(--bs-warning, #f0ad4e) 18%, var(--os-surface, transparent)); color: var(--os-text-primary, inherit);
    border-block-end: 1px solid color-mix(in srgb, var(--bs-warning, #f0ad4e) 45%, transparent); font-size: var(--os-text-sm, 13px); }
  .live-doc-bar[hidden] { display: none; }
  .live-doc-bar-text { flex: 1 1 240px; min-width: 0; }
  .live-doc-bar button { border: 1px solid var(--os-border, rgba(127,127,127,.4)); background: var(--os-surface-raised, transparent);
    color: inherit; border-radius: var(--os-radius-sm, 6px); padding: 3px 10px; cursor: pointer; transition: background var(--os-motion-duration-fast, 120ms) ease, transform var(--os-motion-duration-fast, 80ms) ease; }
  .live-doc-bar button:hover { background: color-mix(in srgb, var(--os-accent, #4f8cff) 18%, transparent); }
  .live-doc-bar button:active { transform: scale(0.97); }
  .live-doc-bar button[data-primary="true"] { background: var(--os-accent, #4f8cff); color: var(--os-on-accent, #fff); border-color: transparent; }
`;

/**
 * A "changed on disk" bar: { element, show(message, actions), hide() }. actions: [{ id, label, primary, run }].
 * Buttons carry data-action so tests and automation can target them semantically.
 */
export function createChangeBar(doc) {
  const element = doc.createElement("div");
  element.className = "live-doc-bar";
  element.setAttribute("role", "alert");
  element.hidden = true;
  const text = doc.createElement("span");
  text.className = "live-doc-bar-text";
  element.appendChild(text);
  return {
    element,
    get visible() { return !element.hidden; },
    get message() { return text.textContent; },
    show(message, actions = []) {
      text.textContent = message;
      for (const old of [...element.querySelectorAll("button")]) old.remove();
      for (const action of actions) {
        const button = doc.createElement("button");
        button.type = "button";
        button.textContent = action.label;
        button.dataset.action = action.id;
        if (action.primary) button.dataset.primary = "true";
        button.addEventListener("click", () => action.run());
        element.appendChild(button);
      }
      element.hidden = false;
    },
    hide() { element.hidden = true; }
  };
}

/**
 * Watches the files of open documents and reports real content changes, one at a time per file.
 *
 * options:
 *   rpc(method, params)       the app's RPC call (FileManagerRpc.watchDirectory / unwatchDirectory)
 *   socket                    the app's event socket (receives "directory-changed" and "document-file-written")
 *   read(path) -> string      reads the file as the app loads it (same encoding)
 *   baseline(path) -> string  what the app last loaded or saved for that file (null: unknown, always report)
 *   onChange(path, content, { by })  called with the new content; `by` is "assistant" when the Assistant wrote it
 */
export class LiveDocumentWatch {
  static get log() { return this._log || (this._log = new Logger("LiveDocumentWatch")); }
  get log() { return this._log || (this._log = new Logger("LiveDocumentWatch")); }

  constructor({ rpc, socket, read, baseline, onChange, debounceMs = 60 } = {}) {
    this.rpc = rpc;
    this.socket = socket || null;
    this.read = read;
    this.baseline = baseline || (() => null);
    this.onChange = onChange;
    this.debounceMs = debounceMs;
    this.files = new Set();
    this.dirs = new Map();          // dir -> number of open files in it
    this.queues = new Map();        // path -> promise chain
    this.timers = new Map();
    this.assistantWrites = new Map();   // path -> time of the Assistant's last write notice
    this.disposed = false;
    this._onDirectoryChanged = event => this._directoryChanged(event);
    this._onAssistantWrite = event => this._assistantWrite(event);
    this._onConnect = () => this._rearm();
    this.socket?.on?.("directory-changed", this._onDirectoryChanged);
    this.socket?.on?.("document-file-written", this._onAssistantWrite);
    this.socket?.on?.("connect", this._onConnect);
  }

  static dirname(filePath) {
    const value = String(filePath);
    const cut = value.lastIndexOf("/");
    return cut > 0 ? value.slice(0, cut) : "/";
  }

  /** Make the watched set exactly these file paths (null/empty entries ignored). Cheap to call on every tab change. */
  sync(paths) {
    if (this.disposed) return;
    const next = new Set([...(paths || [])].filter(item => typeof item === "string" && item.startsWith("/")));
    for (const file of [...this.files]) if (!next.has(file)) this._drop(file);
    for (const file of next) if (!this.files.has(file)) this._add(file);
  }

  _add(file) {
    this.files.add(file);
    const dir = LiveDocumentWatch.dirname(file);
    const count = this.dirs.get(dir) || 0;
    this.dirs.set(dir, count + 1);
    if (count === 0) this._watch(dir);
  }

  _drop(file) {
    this.files.delete(file);
    clearTimeout(this.timers.get(file));
    this.timers.delete(file);
    const dir = LiveDocumentWatch.dirname(file);
    const count = (this.dirs.get(dir) || 1) - 1;
    if (count > 0) { this.dirs.set(dir, count); return; }
    this.dirs.delete(dir);
    Promise.resolve(this.rpc?.("FileManagerRpc.unwatchDirectory", { directoryPath: dir })).catch(error => this.log.debug("unwatch failed", { dir, message: error?.message }));
  }

  _watch(dir) {
    Promise.resolve(this.rpc?.("FileManagerRpc.watchDirectory", { directoryPath: dir }))
      .catch(error => this.log.warn("Could not watch the folder of an open document; external changes will show on the next save check", { dir, message: error?.message }));
  }

  _rearm() { for (const dir of this.dirs.keys()) this._watch(dir); }

  _directoryChanged({ event, itemPath } = {}) {
    if (!["change", "add"].includes(event) || !this.files.has(itemPath)) return;
    this.check(itemPath);
  }

  _assistantWrite({ path: filePath } = {}) {
    if (!this.files.has(filePath)) return;
    this.assistantWrites.set(filePath, Date.now());
    this.check(filePath);
  }

  /** Read the file now (debounced per path) and report it when it differs from the app's baseline. */
  check(filePath) {
    if (this.disposed || !this.files.has(filePath)) return Promise.resolve(false);
    clearTimeout(this.timers.get(filePath));
    return new Promise(resolve => {
      this.timers.set(filePath, setTimeout(() => {
        this.timers.delete(filePath);
        resolve(this.checkNow(filePath));
      }, this.debounceMs));
    });
  }

  /** Same as check, without the debounce; serialized per file. Resolves true when a change was reported. */
  checkNow(filePath) {
    const previous = this.queues.get(filePath) || Promise.resolve();
    const turn = previous.then(() => this._compare(filePath)).catch(error => {
      this.log.warn("Open document change check failed", { message: error?.message });
      return false;
    });
    this.queues.set(filePath, turn);
    return turn;
  }

  async _compare(filePath) {
    if (this.disposed || !this.files.has(filePath)) return false;
    let content;
    try { content = await this.read(filePath); }
    catch (error) { this.log.debug("open document unreadable (moved or mid-write)", { message: error?.message }); return false; }
    if (typeof content !== "string" || this.disposed || !this.files.has(filePath)) return false;
    if (content === this.baseline(filePath)) return false;
    const noticed = this.assistantWrites.get(filePath);
    const by = noticed && Date.now() - noticed < 10_000 ? "assistant" : "external";
    if (by === "assistant") this.assistantWrites.delete(filePath);
    await this.onChange?.(filePath, content, { by });
    return true;
  }

  dispose() {
    if (this.disposed) return;
    this.sync([]);
    this.disposed = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.socket?.off?.("directory-changed", this._onDirectoryChanged);
    this.socket?.off?.("document-file-written", this._onAssistantWrite);
    this.socket?.off?.("connect", this._onConnect);
  }
}

/** Per-key debounced runner for auto-save: schedule(key, fn) runs fn once `delayMs` after the last schedule for key. */
export class Debouncer {
  constructor(delayMs = 1000) { this.delayMs = delayMs; this.timers = new Map(); }
  schedule(key, fn, delayMs = this.delayMs) {
    clearTimeout(this.timers.get(key));
    this.timers.set(key, setTimeout(() => { this.timers.delete(key); fn(); }, delayMs));
  }
  pending(key) { return this.timers.has(key); }
  cancel(key) { clearTimeout(this.timers.get(key)); this.timers.delete(key); }
  clear() { for (const timer of this.timers.values()) clearTimeout(timer); this.timers.clear(); }
}
