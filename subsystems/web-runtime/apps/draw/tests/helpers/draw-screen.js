// The real Draw component on a small stand-in page: its own initialize() builds the toolbar and the
// canvas, clicks go through the listeners it added, and the file service keeps files in memory.
import { createHash } from "node:crypto";
import { OsAppShellBase } from "@appmage/app-sdk";
import { drawComponent } from "./draw-component-fixture.js";
import { SoftwareCanvas } from "../../../system-ui-server/tests/helpers/software-canvas.js";

export class Element {
  constructor(tag, sink) { Object.assign(this, { tagName: String(tag).toUpperCase(), style: {}, dataset: {}, children: [], listeners: new Map(), attributes: {}, isConnected: true, title: "", textContent: "", innerHTML: "", classList: { add() {}, remove() {}, toggle() {} } }); sink?.push(this); }
  append(...nodes) { this.children.push(...nodes); }
  appendChild(node) { this.children.push(node); return node; }
  addEventListener(type, fn) { this.listeners.set(type, [...(this.listeners.get(type) || []), fn]); }
  removeEventListener(type, fn) { this.listeners.set(type, (this.listeners.get(type) || []).filter((f) => f !== fn)); }
  setAttribute(k, v) { this.attributes[k] = v; }
  getAttribute(k) { return this.attributes[k] ?? null; }
  removeAttribute(k) { delete this.attributes[k]; }
  replaceChildren(...nodes) { this.children = nodes; }
  focus() { this.focused = true; }
  querySelector() { return null; }
  querySelectorAll() { return []; }
  getBoundingClientRect() { return { left: 0, top: 0, width: 200, height: 150 }; }
}

/** The window's canvas: the software one, with the listeners the app adds. */
class ScreenCanvas extends SoftwareCanvas {
  listeners = new Map();
  addEventListener(type, fn) { this.listeners.set(type, [...(this.listeners.get(type) || []), fn]); }
  getBoundingClientRect() { return { left: 0, top: 0, width: this.width, height: this.height }; }
}

const sha = (b) => `sha256:${createHash("sha256").update(b).digest("hex")}`;
/** FileManagerRpc in memory. `fail(method, params)` may return an error to throw. */
export function fileService(files = {}, { fail = () => null } = {}) {
  const disk = new Map(Object.entries(files).map(([k, v]) => [k, Buffer.from(v)]));
  const calls = [];
  const rpc = async (name, params = {}) => {
    const method = name.replace("FileManagerRpc.", "");
    calls.push([method, params]);
    const error = fail(method, params);
    if (error) throw error;
    const missing = () => Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    switch (method) {
      case "readFile": if (!disk.has(params.filePath)) throw missing(); return { content: disk.get(params.filePath).toString(params.encoding === "base64" ? "base64" : "utf8") };
      case "getFileDigest": if (!disk.has(params.filePath)) throw missing(); return { sha256: sha(disk.get(params.filePath)), size: disk.get(params.filePath).length };
      case "getFileMetadata": if (!disk.has(params.filePath)) throw missing(); return { isDirectory: false, size: disk.get(params.filePath).length };
      case "writeFileVerified": {
        if (params.createOnly && disk.has(params.filePath)) throw Object.assign(new Error("exists"), { code: "FILE_EXISTS" });
        const b = Buffer.from(params.contentBase64, "base64"); disk.set(params.filePath, b); return { success: true, sha256: sha(b), bytes: b.length };
      }
      case "writeFile": disk.set(params.filePath, Buffer.from(params.content, params.encoding === "base64" ? "base64" : "utf8")); return { success: true };
      case "getUserDirectories": return { home: "/home/u", pictures: "/home/u/Pictures", documents: "/home/u/Documents" };
      default: return {};
    }
  };
  return { rpc, disk, calls, text: (path) => disk.get(path)?.toString("utf8") };
}

/** answer(type, message, options) for dialogs; pick(mode, options) for the file picker. */
export async function drawnApp({ files = {}, fail, answer = () => null, pick = () => null, config = {}, t }  = {}) {
  const hotkeys = new Map(), made = [], asked = [], picks = [], alerts = [], toasts = [];
  const service = fileService(files, { fail });
  const app = drawComponent(config);
  Object.assign(app, {
    rpc: service.rpc, t: t || ((text, vars = {}) => String(text).replace(/\{(\w+)\}/gu, (_, name) => vars[name])),
    setMenuModel(menu) { this.menuModel = menu; }, setTabs() {}, setWindowTitle(title) { this.shownTitle = title; }, registerHotkey(name, shortcut, label, fn) { hotkeys.set([shortcut.ctrlKey && "Ctrl", shortcut.shiftKey && "Shift", shortcut.key].filter(Boolean).join("+"), { label, fn }); }, scheduleSaveTabsState() {}, emit() {},
    showDialog: async (type, message, options) => { if (type === "alert") { alerts.push(message); return true; } asked.push({ type, message, options }); return answer(type, message, options); },
    showFileSelectorDialog: async (mode, patterns, options) => { picks.push({ mode, patterns, options }); return pick(mode, options); },
    createCanvas: (w, h) => new SoftwareCanvas(w, h),
    appClient: { notifier: { toast: (message) => toasts.push(message) } },
  });
  app._log = { debug() {}, info() {}, warn() {}, error() {} };
  const document = { createElement: (tag) => (tag === "canvas" ? new ScreenCanvas(200, 150) : new Element(tag, made)), getElementById: () => null, addEventListener() {}, removeEventListener() {}, head: { append() {}, appendChild() {} } };
  const page = globalThis.document, base = OsAppShellBase.prototype.initialize;
  globalThis.document = document;
  OsAppShellBase.prototype.initialize = async function initialize() { this.workspaceHost = new Element("div"); };
  try {
    app.initializeCapabilities(); app.markCapabilitiesReady();
    await app.initialize();
  } finally { globalThis.document = page; OsAppShellBase.prototype.initialize = base; }
  const buttons = made.filter((node) => node.tagName === "BUTTON");
  /** The pointer on the canvas, in screen pixels. A drag is down, one move and up. */
  const pointer = async (type, x, y) => { for (const fn of app.canvas.listeners.get(`pointer${type}`) || []) await fn({ button: 0, pointerId: 1, clientX: x, clientY: y, target: app.canvas }); };
  const drag = async (from, to) => { await pointer("down", ...from); await pointer("move", ...to); await pointer("up", ...to); };
  const press = async (keys) => { await hotkeys.get(keys).fn({}); };
  return { app, hotkeys, pointer, drag, press, made, buttons, asked, picks, alerts, toasts, ...service, button: (title) => buttons.find((b) => b.title === title) };
}

/** A person's click: every listener the button has, then time for what it started. */
export async function click(button) {
  const event = { type: "click", target: button, preventDefault() {}, stopPropagation() {} };
  await Promise.all((button.listeners.get("click") || []).map((fn) => fn(event)));
  await new Promise((resolve) => setTimeout(resolve, 10));
}
