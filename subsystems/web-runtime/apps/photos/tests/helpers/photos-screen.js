// The real Photos component on a small stand-in page: its own initialize() builds the interface,
// pictures are decoded and encoded for real (tests/helpers/software-canvas.js), and the file service
// keeps files in memory.
import { OsAppShellBase } from "@appmage/app-sdk";
import { photosComponent } from "./photos-component-fixture.js";
import { Element, fileService } from "../../../draw/tests/helpers/draw-screen.js";
import { SoftwareCanvas, decodePicture, encodePicture } from "../../../system-ui-server/tests/helpers/software-canvas.js";

/** A w×h picture file: `color(x, y)` gives [r, g, b, a]. */
export function pictureFile(width, height, color, type = "image/png") {
  const canvas = new SoftwareCanvas(width, height);
  for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) canvas.data.set(color(x, y), (y * width + x) * 4);
  return encodePicture(canvas, type)[0];
}
export const plain = (...rgba) => () => rgba;

/** answer(message, options) for questions; pick(mode, options) for the file picker; slow(name) delays a decode. */
export async function photosApp({ files = {}, fail, answer = () => null, pick = () => null, open, drafts } = {}) {
  const hotkeys = new Map(), made = [], asked = [], picks = [], alerts = [], toasts = [];
  const service = fileService(files, { fail });
  const page = { document: globalThis.document, observer: globalThis.ResizeObserver, base: OsAppShellBase.prototype.initialize };
  globalThis.document = { createElement: (tag) => (tag === "canvas" ? new SoftwareCanvas(200, 150) : new Element(tag, made)), getElementById: () => null, addEventListener() {}, removeEventListener() {}, head: { append() {}, appendChild() {} } };
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
  globalThis.requestAnimationFrame = () => 0;
  globalThis.createImageBitmap = async (blob) => decodePicture(new Uint8Array(await blob.arrayBuffer()));
  globalThis.Image = class { decode() { return Promise.reject(new Error("no picture")); } };
  const app = photosComponent(drafts ? { draftDatabase: drafts, draftDelayMs: 1 } : {});
  Object.assign(app, {
    rpc: service.rpc, t: (text, vars = {}) => String(text).replace(/\{(\w+)\}/gu, (_, name) => vars[name]),
    createShell() {}, setMenuModel(menu) { this.menuModel = menu; }, setTabs() {}, setWindowTitle(title) { this.shownTitle = title; }, registerHotkey(name, shortcut, label, fn) { hotkeys.set([shortcut.ctrlKey && "Ctrl", shortcut.shiftKey && "Shift", shortcut.key].filter(Boolean).join("+"), { label, fn }); }, emit() {},
    readDocumentFile: async (filePath, encoding) => (await service.rpc("FileManagerRpc.readFile", { filePath, encoding })).content,
    showDialog: async (type, message, options) => { if (type === "alert") { alerts.push(message); return true; } asked.push({ type, message, options }); return answer(message, options); },
    showFileSelectorDialog: async (mode, patterns, options) => { picks.push({ mode, patterns, options }); return pick(mode, options); },
    resizeViewport() {}, workspaceHost: new Element("div"),
    appClient: { notifier: { toast: (message) => toasts.push(message) } },
  });
  app._log = { debug() {}, info() {}, warn() {}, error() {} };
  OsAppShellBase.prototype.initialize = async function initialize() {};
  try {
    app.initializeCapabilities(); app.markCapabilitiesReady();
    await app.initialize();
  } finally { OsAppShellBase.prototype.initialize = page.base; }
  if (open) for (const filePath of [open].flat()) { await app.loadFile(filePath); await app.editorReady; }
  else app.newUntitledTab();
  await app._recoverDrafts();
  const buttons = made.filter((node) => node.tagName === "BUTTON");
  const run = (id, input = {}) => app.applicationContract.execute(id, input);
  /** A drag over the stage in screen pixels, through the listeners the app added. */
  const drag = async (from, to) => {
    for (const [type, [x, y]] of [["pointerdown", from], ["pointermove", to], ["pointerup", to]]) for (const fn of app.stage.listeners.get(type)) await fn({ clientX: x, clientY: y, pointerId: 1, button: 0 });
  };
  const press = async (keys) => { await hotkeys.get(keys).fn({}); await new Promise((resolve) => setTimeout(resolve, 20)); };
  return {
    app, hotkeys, drag, doc: () => app.applicationContract.read("photos.state").value.document, press, made, asked, picks, alerts, toasts, run, ...service, button: (title) => buttons.find((b) => b.title === title),
    pixel: (filePath, x, y) => decodePicture(service.disk.get(filePath)).pixel(x, y),
    close() { app.destroy(); globalThis.document = page.document; globalThis.ResizeObserver = page.observer; },
  };
}
