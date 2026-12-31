// A composer on a small stand-in for the page: enough of the DOM for the composer's own code to run (elements found by
// id or class in the markup it wrote, listeners, values), so a test presses what a person presses and reads what they see.
globalThis.translationManager ??= { t: (key, values = {}) => key.replace(/\{(\w+)\}/gu, (whole, name) => values?.[name] ?? whole) };
import { MailStateStore } from "../../src/client/MailStateStore.js";
import { MailComposerModal } from "../../src/client/components/MailComposerModal.js";

/** The markup between a tag that ends at `from` and its own closing tag. */
function inside(html, from, name) {
  let depth = 1;
  const tags = new RegExp(`<(/?)${name}\\b[^>]*>`, "gu"); tags.lastIndex = from;
  for (let tag; (tag = tags.exec(html));) if (!(depth += tag[1] ? -1 : 1)) return html.slice(from, tag.index);
  return "";
}

export class ScreenElement {
  constructor(name = "div") {
    this.name = name; this.style = {}; this.value = ""; this.disabled = false; this.inert = false; this.dataset = {}; this.files = [];
    this.classes = new Set(); this.listeners = new Map(); this.found = new Map(); this.html = ""; this.textContent = ""; this.attributes = {};
    this.classList = { add: c => this.classes.add(c), remove: c => this.classes.delete(c), contains: c => this.classes.has(c),
      toggle: (c, on = !this.classes.has(c)) => { if (on) this.classes.add(c); else this.classes.delete(c); return on; } };
  }
  get innerHTML() { return this.html; }
  set innerHTML(value) { this.html = String(value); this.found.clear(); }
  get innerText() { return this.html.replace(/<\/p>\s*<p>/gu, "\n\n").replace(/<br>/gu, "\n").replace(/<[^>]+>/gu, ""); }
  querySelector(selector) {
    if (this.found.has(selector)) return this.found.get(selector);
    const key = selector.replace(/^[#.]/u, "");
    const tag = new RegExp(`<(\\w+)[^>]*\\b(?:id|class)="(?:[^"]* )?${key}(?: [^"]*)?"[^>]*>`, "u").exec(this.html);
    if (!tag) return null;
    const element = new ScreenElement(tag[1]);
    element.value = /\bvalue="([^"]*)"/u.exec(tag[0])?.[1] ?? "";
    for (const c of (/\bclass="([^"]*)"/u.exec(tag[0])?.[1] || "").split(/\s+/u)) if (c) element.classes.add(c);
    element.checked = /\schecked\b/u.test(tag[0]); if (/\bstyle="[^"]*display: none/u.test(tag[0])) element.style.display = "none";
    if (tag[1] === "select") element.value = /<option value="([^"]*)" selected/u.exec(this.html)?.[1] ?? /<option value="([^"]*)"/u.exec(this.html)?.[1] ?? "";
    element.html = inside(this.html, tag.index + tag[0].length, tag[1]);
    this.found.set(selector, element);
    return element;
  }
  querySelectorAll() { return []; }
  setAttribute(k, v) { this.attributes[k] = v; } getAttribute(k) { return this.attributes[k] ?? null; } removeAttribute(k) { delete this.attributes[k]; }
  addEventListener(type, fn) { this.listeners.set(type, [...(this.listeners.get(type) || []), fn]); }
  removeEventListener(type, fn) { this.listeners.set(type, (this.listeners.get(type) || []).filter(f => f !== fn)); }
  async fire(type, event = {}) {
    for (const fn of [...(this.listeners.get(type) || [])]) await fn({ type, target: this, preventDefault() {}, stopPropagation() {}, ...event });
  }
  appendChild(child) { child.onerror?.(new Error("no script on this page")); return child; }
  focus() { this.focused = true; } remove() {} closest() { return null; } click() { return this.fire("click"); }
}

/** A file as the picker gives it; `gone` stands for one that can't be read any more. */
export const screenFile = (name, content, { gone = false } = {}) => {
  const blob = new Blob([content]);
  return { name, type: "text/plain", size: blob.size, slice: (a, b) => gone ? { arrayBuffer: () => Promise.reject(new Error("NotReadableError")) } : blob.slice(a, b) };
};

/** The session server's side of drafts, as MailRpc answers: ids, revisions, stored files, Trash. */
export function draftServer() {
  const drafts = new Map(), files = new Map(), uploads = new Map(), sent = [];
  const server = { drafts, files, sent, trashed: [], failSave: null, onSend: () => ({ success: true, messageId: "m1" }), beforeSave: null, outbox: [] };
  let n = 0;
  server.answer = async (method, args) => {
    const name = method.split(".")[1];
    if (name === "saveDraft") {
      await server.beforeSave?.(args);
      if (server.failSave) throw server.failSave;
      const stored = args.draftId ? drafts.get(args.draftId) : null;
      const conflict = Boolean(stored && args.revision !== stored.revision);
      const draftId = stored && !conflict ? args.draftId : `draft_${n += 1}`;
      const attachments = (args.attachments || []).map(a => a.id ? a : { id: `file_${n += 1}`, filename: a.filename, contentType: "text/plain", sizeBytes: 1 });
      drafts.set(draftId, { ...args, draftId, attachments, revision: (conflict ? 0 : stored?.revision || 0) + 1 });
      return { success: true, draftId, id: draftId, revision: drafts.get(draftId).revision, conflict, attachments };
    }
    if (name === "getMessage") { const d = drafts.get(args.messageId); return d ? { ...d, id: d.draftId, flags: { draft: true } } : null; }
    if (name === "beginAttachment") { const id = `file_${n += 1}`; if (!args.sizeBytes) { files.set(id, ""); return { id, complete: true }; } uploads.set(`up_${id}`, { id, pieces: [] }); return { id, uploadId: `up_${id}`, chunkMaxBytes: 4 }; }
    if (name === "appendAttachment") { const u = uploads.get(args.uploadId); if (args.index !== u.pieces.length) throw new Error("out of order"); u.pieces.push(Buffer.from(args.contentBase64, "base64")); return { nextIndex: args.index + 1 }; }
    if (name === "finishAttachment") { const u = uploads.get(args.uploadId); files.set(u.id, Buffer.concat(u.pieces).toString()); return { id: u.id, sizeBytes: args.sizeBytes }; }
    if (name === "moveMessages") { server.trashed.push(...args.messageIds); for (const id of args.messageIds) drafts.delete(id); return { moved: args.messageIds, failed: [], localOnly: args.messageIds }; }
    if (name === "sendMail") { sent.push(structuredClone(args)); const r = await server.onSend(args); if (r?.success || r?.queued) drafts.delete(args.draftId); return r; }
    if (name === "getOutbox") return server.outbox;
    return {};
  };
  return server;
}

/** @param {(method: string, args: object) => any} answer what the session server answers */
export async function openScreen(answer = () => ({}), draft = null, { accounts = [{ accountId: "acc_1", accountLabel: "Me", email: "me@example.com" }], gone = [] } = {}) {
  const before = { document: globalThis.document, window: globalThis.window };
  const page = new ScreenElement("body");
  globalThis.document = { createElement: name => new ScreenElement(name), head: page, body: page, addEventListener() {}, removeEventListener() {} };
  globalThis.window = { DOMPurify: { addHook() {}, removeHook() {}, sanitize: html => html }, addEventListener() {}, removeEventListener() {} };
  // (files are read with Blob.slice; see screenFile)
  const calls = [];
  const store = new MailStateStore({ rpc: async (method, args) => { calls.push([method, structuredClone(args)]); return answer(method, args); } });
  store.setState({ accounts, gone });
  const composer = new MailComposerModal(store, null);
  const screen = {
    store, composer, calls, called: method => calls.filter(([m]) => m === method).map(([, args]) => args),
    get: id => composer.container.querySelector(id.startsWith(".") ? id : `#${id}`),
    /** What the person sees in a field: the names on its pills. */
    pills: type => [...(composer.container.querySelector(`#${type}-pill-list`)?.innerHTML || "").matchAll(/pill-text">([^<]*)</gu)].map(m => m[1]),
    files: () => [...(composer.container.querySelector("#composer-attachments-row")?.innerHTML || "").matchAll(/att-chip-name"[^>]*>([^<]*)</gu)].map(m => m[1]),
    /** Presses the ✕ of the nth pill or file as it is drawn now. */
    async pressRemove(field, index) {
      const isFile = field === "attachments";
      const html = composer.container.querySelector(isFile ? "#composer-attachments-row" : `#${field}-pill-list`).innerHTML;
      const buttons = [...html.matchAll(isFile ? /class="att-chip-remove"[^>]*data-index="(\d+)"/gu : /class="pill-remove"[^>]*data-type="\w+" data-index="(\d+)"/gu)];
      const button = { getAttribute: name => name === "data-type" ? field : buttons[index][1] };
      await screen.get(".mail-composer-window").fire("click", { target: { closest: selector => selector === (isFile ? ".att-chip-remove" : ".pill-remove") ? button : null } });
    },
    async addPerson(type, address) { const input = screen.get(`${type}-input`); input.value = address; await input.fire("keydown", { key: "Enter" }); },
    async type(text) { const editor = screen.get("composer-editor"); editor.innerHTML = text; await editor.fire("input"); },
    settle: (ms = 0) => new Promise(resolve => setTimeout(resolve, ms)),
    leave() { composer.destroy(); store.destroy(); Object.assign(globalThis, before); }
  };
  store.openComposer(draft);
  await screen.settle(5);
  return screen;
}
