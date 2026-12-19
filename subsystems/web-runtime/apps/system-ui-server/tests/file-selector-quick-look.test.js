// In the file picker the arrow keys move through the files, and Space previews the selected
// one with Quick Look above the picker (lane "stacked"), which stays open underneath.
import test from "node:test";
import assert from "node:assert/strict";
import { FileSelectorDialog } from "../src/client/components/file-manager/FileSelectorDialog.js";

function picker(items) {
  const dialog = Object.create(FileSelectorDialog.prototype);
  const rows = items.map(() => {
    const attrs = {};
    return { attrs, tabIndex: -1, focused: false, setAttribute(k, v) { attrs[k] = v; }, focus() { this.focused = true; }, scrollIntoView() {} };
  });
  const calls = [];
  Object.assign(dialog, {
    items, multiSelect: false, selectedItems: new Map(), selectedItem: null, nameInput: null,
    container: { querySelectorAll: () => rows },
    log: { warn() {} },
    rpc: async (method, params) => { calls.push({ method, params }); return { success: true }; },
  });
  return { dialog, rows, calls };
}

const files = [
  { path: "/home/u/Docs", name: "Docs", isDir: true, size: 0 },
  { path: "/home/u/a.png", name: "a.png", isDir: false, size: 10 },
  { path: "/home/u/b.txt", name: "b.txt", isDir: false, size: 20 },
];

test("the arrow keys select a file and give its row focus", () => {
  const { dialog, rows } = picker(files);
  dialog.selectIndex(1);
  assert.equal(dialog.selectedItem.path, "/home/u/a.png");
  assert.equal(rows[1].attrs["aria-selected"], "true");
  assert.equal(rows[0].attrs["aria-selected"], "false");
  assert.equal(rows[1].focused, true);
  assert.equal(rows[1].tabIndex, 0);
  dialog.selectIndex(9);
  assert.equal(dialog.selectedItem.path, "/home/u/b.txt", "stops at the last file");
});

test("Space previews the selected file stacked above the picker, with the folder's files around it", async () => {
  const { dialog, calls } = picker(files);
  dialog.selectIndex(2);
  await dialog.quickLook();
  assert.equal(calls.length, 1);
  const { method, params } = calls[0];
  assert.equal(method, "DesktopWindowRpc.openTransientSurface");
  assert.equal(params.component, "quick_look");
  assert.equal(params.lane, "stacked", "not the modal lane, which would replace the picker");
  assert.deepEqual(params.props.items.map(i => i.path), files.map(f => f.path));
  assert.equal(params.props.index, 2);
});

test("with nothing selected Space opens nothing", async () => {
  const { dialog, calls } = picker(files);
  assert.equal(await dialog.quickLook(), null);
  assert.equal(calls.length, 0);
});

test("the transient RPC admits the stacked lane, and a stacked surface leaves the launcher's lane open", async () => {
  const { default: DesktopWindowRpc } = await import("../src/server/rpc/DesktopWindowRpc.js");
  const { getRpcMethods } = await import("../../user-session-server/src/runtime-kit/index.js");
  new DesktopWindowRpc({}, {});
  const methods = getRpcMethods(DesktopWindowRpc);
  const schema = methods.get("openTransientSurface").schema;
  assert.equal(schema.safeParse({ component: "quick_look", lane: "stacked", props: { items: [{ path: "/home/u/a.png" }] } }).success, true);
  assert.equal(methods.get("dismissTransientSurface").schema.safeParse({ lane: "stacked" }).success, true);

  const { default: DesktopWindowService } = await import("../src/server/services/DesktopWindowService.js");
  const emitted = [];
  const target = { emit: (name, payload) => emitted.push({ name, payload }) };
  const service = Object.create(DesktopWindowService.prototype);
  Object.assign(service, { transientGeneration: 0, activeTransientByLane: new Map(), transientModalQueue: [], transientTarget: () => target,
    resolveTransientAnchor: async () => null, appServer: { io: { emit: (name, payload) => emitted.push({ name, payload }) } } });
  await service.openTransientSurface({ component: "launcher", lane: "interactive" });
  await service.openTransientSurface({ component: "quick_look", lane: "stacked", props: { items: [] } });
  assert.equal(service.activeTransientByLane.get("interactive")?.component, "launcher", "the launcher stays open under Quick Look");
  assert.equal(service.activeTransientByLane.get("stacked")?.component, "quick_look");
  assert.ok(!emitted.some(e => e.name === "transient-surface-close"), "nothing was closed");
});
