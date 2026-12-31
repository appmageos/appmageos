// A preview that doesn't work says so in a sentence, with the reason when it is known (docs/usage.md "Previews").
import test from "node:test";
import assert from "node:assert/strict";
import { Element } from "../../draw/tests/helpers/draw-screen.js";
import { FilePreviewPanel } from "../src/client/components/FilePreviewPanel.js";
import { FilePropertiesPanel } from "../src/client/components/FilePropertiesPanel.js";
import { FileStatusBar } from "../src/client/components/FileStatusBar.js";
import { QuickLook } from "../src/client/components/QuickLook.js";

class Node extends Element { replaceChildren(...nodes) { this.children = nodes; } }
const words = (node) => [node.textContent, ...(node.children || []).map(words)].filter(Boolean).join(" ");
const t = (text, params = {}) => text.replace(/\{(\w+)\}/gu, (_all, key) => params[key]);
const log = { info() {}, warn() {}, error() {} };

function panel(more = {}) {
  const view = Object.create(FilePreviewPanel.prototype), made = [];
  const el = (tag, className = "", text = "") => {
    const node = Object.assign(new Node(tag), { className, textContent: text, handlers: {} });
    node.addEventListener = (type, run) => { node.handlers[type] = run; };
    made.push(node); return node;
  };
  Object.defineProperty(view, "log", { value: log });
  return { view: Object.assign(view, { el, button: (className, _html, press) => Object.assign(el("button", className), { press }), t, ...more }), made };
}

test("a folder or web page that can't be read gives the reason, not the raw error", async () => {
  const { view } = panel({ rpc: async () => { throw Object.assign(new Error("EACCES: permission denied, scandir '/p/x'"), { code: "EACCES" }); } });
  const folder = new Node("div");
  await view.renderArchiveOrDirTree(folder, { path: "/p/x", isDir: true });
  assert.match(words(folder), /Error loading preview.*you do not have permission/u);
  assert.doesNotMatch(words(folder), /scandir|Extract Here/u);

  const page = new Node("div");
  view.readTextFileSecurely = async () => { throw new Error("HTTP 500: internal trace"); };
  await view.renderSandboxedHtml(page, { path: "/p/x.html", name: "x.html", size: 5 });
  assert.equal(words(page), "Error loading preview", "no known reason: none is invented");
});

test("a text that is gone is told as that", async () => {
  const { view } = panel(), saved = globalThis.fetch;
  globalThis.fetch = async () => new Response("no such file /p/a.log", { status: 404 });
  try { await assert.rejects(view.readTextHead("/p/a.log", 10), { code: "ENOENT" }); } finally { globalThis.fetch = saved; }
});

test("a broken picture is not an empty card", () => {
  const { view, made } = panel(), host = new Node("div");
  view.renderImageViewer(host, "/api/files/stream?path=x", "x.png");
  made.find((node) => node.tagName === "IMG").handlers.error({ type: "error" });
  assert.equal(words(host), "Error loading preview");
});

test("Quick Look's Copy text shows a sentence when reading fails", async () => {
  const shown = [], look = Object.create(QuickLook.prototype), button = Object.assign(new Node("button"), { dataset: { act: "text" } });
  let press;
  button.addEventListener = (_type, run) => { press = run; };
  Object.defineProperty(look, "log", { value: log });
  Object.assign(look, { t, items: [{ path: "/p/a.png", name: "a.png" }], index: 0, element: { querySelectorAll: () => [button] }, status: (text, tone) => shown.push([text, tone]), rpc: async () => { throw new Error("spawn ENOENT /usr/bin/ocr"); } });
  look.renderFrame();
  press({ stopPropagation() {} });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(shown.at(-1), ["Could not read text", "error"]);
});

test("Properties of the file chosen last: a late answer about the one before adds nothing to them", async () => {
  const { view, made } = panel(), waiting = new Map();
  const properties = Object.create(FilePropertiesPanel.prototype);
  Object.defineProperty(properties, "log", { value: log });
  Object.assign(properties, { el: view.el, t, container: Object.assign(new Node("div"), { style: {} }), activeItem: null,
    app: { browser: { getFileTypeDesc: () => "Text", formatBytes: String, formatDate: String } },
    rpc: (_method, { filePath }) => new Promise((answer) => waiting.set(filePath, answer)) });
  const about = (name) => properties.showProperties({ path: `/p/${name}`, name, isDir: false, size: 1, mode: 0o100644 });
  const first = about("a.txt"), second = about("b.png");
  waiting.get("/p/b.png")({ defaultAppId: "photos", apps: [{ id: "photos", name: "Photos" }] }); await second;
  waiting.get("/p/a.txt")({ defaultAppId: "editor", apps: [{ id: "editor", name: "Text Editor" }] }); await first;
  assert.match(words(properties.container), /Photos/u);
  assert.doesNotMatch(words(properties.container), /Text Editor/u);
});

test("each permission box in Properties says whose right it is, and Tab reaches Terminal in the status bar", async () => {
  const { view, made } = panel(), app = { browser: { getFileTypeDesc: () => "Text", formatBytes: String, formatDate: String } };
  const properties = Object.create(FilePropertiesPanel.prototype), bar = Object.create(FileStatusBar.prototype);
  for (const part of [properties, bar]) { Object.defineProperty(part, "log", { value: log }); Object.assign(part, { el: view.el, t, app, container: Object.assign(new Node("div"), { style: {} }) }); }
  await Object.assign(properties, { activeItem: null, rpc: async () => ({ apps: [] }) }).showProperties({ path: "/p/a.txt", name: "a.txt", isDir: false, size: 1, mode: 0o100644 });
  const labels = made.filter((node) => node.className === "ofm-perm-check").map((node) => node.getAttribute("aria-label"));
  assert.equal(labels.length, 9);
  assert.equal(new Set(labels).size, 9, labels.join());
  Object.assign(bar, { items: [], selected: [], tasks: [], lastTask: null, space: null, searchLoading: false }).render();
  assert.equal(made.find((node) => node.className === "ofm-status-term-link").tagName.toLowerCase(), "button");
});
