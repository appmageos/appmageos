// Plugged-in disks in the Files window: they come and go by themselves, Eject says what happens (removable-media.md).
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { FileSidebar } from "../src/client/components/FileSidebar.js";
import { FilesModel } from "../src/client/FilesModel.js";
import { OsFileManagerApp } from "../src/client/components/OsFileManagerApp.js";

const HOME = "/run/media/appmage/1000";
const disk = (more = {}) => ({ id: "sdb:57", name: "PHOTOS", state: "open", volumes: [{ id: "sdb1:57", name: "PHOTOS", path: `${HOME}/PHOTOS`, readOnly: false, problem: null }], ...more });
const t = (key, vars = {}) => key.replace(/\{(\w+)\}/gu, (_, name) => vars[name]);

function sidebar(app = {}) {
  const node = (tag, cls = "", text = "") => ({ tag, cls, textContent: text, children: [], dataset: {}, attrs: {}, addEventListener() {}, append(...more) { this.children.push(...more); }, appendChild(more) { this.children.push(more); }, replaceChildren() { this.children = []; }, setAttribute(name, value) { this.attrs[name] = value; }, querySelectorAll: () => [] });
  const s = Object.create(FileSidebar.prototype);
  Object.assign(s, { app, shortcuts: [], cloudDrives: [], removableMedia: [], activePath: "", el: node, t, button: (cls, html, click) => Object.assign(node("button", cls, html), { click, disabled: false }) });
  Object.defineProperty(s, "log", { value: { warn() {} } });
  s.container = node("aside");
  const all = item => [item, ...item.children.flatMap(all)];
  return { s, find: part => all(s.container).filter(item => item.cls.includes(part)), said: () => all(s.container).map(item => item.textContent).filter(Boolean) };
}

test("a disk appears and leaves without opening the window again", async () => {
  const left = []; const { s, find } = sidebar({ leaveFolders: gone => left.push(gone) });
  s.setMedia([disk()]); assert.equal(find("ofm-sidebar-eject-btn").length, 1);
  s.setMedia([]); assert.equal(find("ofm-sidebar-eject-btn").length, 0); assert.deepEqual(left, [[`${HOME}/PHOTOS`]]);
});

test("the sidebar listens from the start and stops when the window closes", async () => {
  const base = Object.getPrototypeOf(FileSidebar.prototype); const [initialize, destroy] = [base.initialize, base.destroy];
  base.initialize = async () => {}; base.destroy = () => {};
  try {
    const socket = new EventEmitter(); const { s, find } = sidebar({ appClient: { rpcClient: { socket } } });
    s.rpc = async method => method === "RemovableMediaRpc.list" ? [disk()] : {};
    await s.initialize(); await s.loaded; assert.equal(find("ofm-sidebar-eject-btn").length, 1);
    socket.emit("removable-media-changed", []); assert.equal(find("ofm-sidebar-eject-btn").length, 0);
    s.destroy(); assert.equal(socket.listenerCount("removable-media-changed"), 0);
  } finally { Object.assign(base, { initialize, destroy }); }
});

test("while it writes nothing says 'remove'; afterwards it does", () => {
  const { s, find, said } = sidebar();
  s.setMedia([disk({ state: "writing" })]);
  assert.equal(find("ofm-sidebar-eject-btn")[0].disabled, true); assert.ok(said().includes("Writing the last data. Do not remove it yet.")); assert.ok(!said().includes("You can remove it now"));
  s.setMedia([disk({ state: "ejected", volumes: [{ id: "sdb1:57", name: "PHOTOS", path: null, problem: null }] })]);
  assert.ok(said().includes("You can remove it now")); assert.equal(find("ofm-sidebar-eject-btn").length, 0);
});

test("Eject is for the whole disk, once, and its volumes each have a row", () => {
  const asked = []; const { s, find } = sidebar({ useDisk: (...args) => { asked.push(args); return new Promise(() => {}); } });
  s.setMedia([disk({ volumes: [disk().volumes[0], { id: "sdb2:57", name: "WORK", path: null, problem: { code: "ENCRYPTED" } }] })]);
  const [eject, ...more] = find("ofm-sidebar-eject-btn"); assert.equal(more.length, 0);
  eject.click({ stopPropagation() {} }); assert.equal(asked[0][0], "eject"); assert.equal(asked[0][1].id, "sdb:57"); assert.equal(eject.disabled, true);
  assert.match(find("ofm-sidebar-note")[0].textContent, /encrypted/u);
});

test("a refused eject is said in a dialog with its reason, and is an error for the Assistant", async () => {
  const model = Object.create(FilesModel.prototype); model.rpc = async (method, params) => { assert.equal(method, "RemovableMediaRpc.eject"); assert.ok(params.waitMs < 3000, "the window is not held up"); return { ok: false, code: "BUSY", programs: ["mpv"] }; };
  await assert.rejects(model.removableDisk("eject", { disk: "sdb:57" }), error => { assert.equal(error.answer.code, "BUSY"); return true; });
  const dialogs = []; const app = Object.create(OsFileManagerApp.prototype);
  Object.assign(app, { t, browser: { reportFailure: async (title, error) => dialogs.push([title, error.message]) }, execute: () => model.removableDisk("eject", { disk: "sdb:57" }) });
  Object.defineProperty(app, "log", { value: { warn() {} } });
  assert.equal(await app.useDisk("eject", disk()), false);
  assert.equal(dialogs[0][0], "PHOTOS was not ejected"); assert.match(dialogs[0][1], /mpv/u);
});

test("no tab stays in a folder that is gone", () => {
  const went = []; const app = Object.create(OsFileManagerApp.prototype);
  Object.assign(app, { _tabs: [{ id: "a", path: `${HOME}/PHOTOS/x`, history: [], historyIndex: 0 }, { id: "b", path: `${HOME}/PHOTOS 2`, history: [] }, { id: "c", path: `${HOME}/PHOTOS`, history: [] }], activeTabId: "a", navigateTo: async place => went.push(place), updateTabs() {} });
  app.leaveFolders([`${HOME}/PHOTOS`]);
  assert.deepEqual(went, ["~"]); assert.equal(app._tabs[1].path, `${HOME}/PHOTOS 2`); assert.equal(app._tabs[2].path, "~");
});
