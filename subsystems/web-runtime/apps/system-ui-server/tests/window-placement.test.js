import test from "node:test";
import assert from "node:assert/strict";
import { placeWindow, viewFor, workspaceCell, halfOf } from "../src/server/desktop/WindowPlacement.js";

function fakes({ grid = { gridWidth: 2, gridHeight: 1 } } = {}) {
  const view = { id: 7, toplevel: true, title: "Files", appId: "org.appmage.Files", output: "eDP-1", workspace: { x: 0, y: 0 }, x: 300, y: 200, width: 900, height: 600 };
  const calls = [];
  const workarea = { x: 0, y: 40, width: 1536, height: 824 };
  const compositor = {
    async listViews() { return [{ id: 1, toplevel: false, title: "panel" }, { ...view }]; },
    async call(method, data = {}) {
      calls.push([method, data]);
      if (method === "appmage/get-workspaces") return { targets: [{ output: "eDP-1", current: true, ...grid }] };
      if (method === "vswitch/send-view") { view.workspace = { x: data.x, y: data.y }; return { result: "ok" }; }
      if (method === "appmage/set-view-geometry") {
        if (!data.query) Object.assign(view, { x: data.x, y: data.y, width: data.width, height: data.height });
        return { id: 7, x: view.x, y: view.y, width: view.width, height: view.height, workarea };
      }
      return { result: "ok" };
    }
  };
  const windows = {
    async listWindows() { return [{ id: "tl-3", appId: "org.appmage.Files", title: "Files", maximized: true }]; },
    async performWindowAction(p) { calls.push(["action", p]); return { ok: true }; }
  };
  return { windows, compositor, calls, view };
}

const quick = { settleMs: 0, sleep: async () => {} };

test("snapping left unmaximizes, takes the left half of the work area and confirms the geometry", async () => {
  const { windows, compositor, calls, view } = fakes();
  const r = await placeWindow(windows, compositor, { app: "files", side: "left" }, quick);
  assert.equal(r.ok, true);
  assert.deepEqual(r.geometry, { x: 0, y: 40, width: 768, height: 824 });
  assert.deepEqual(calls.find((c) => c[0] === "action")[1], { id: "tl-3", action: "unmaximize" });
  assert.equal(view.x, 0);
});

test("moving to workspace 2 sends the view there and confirms its workspace; a missing workspace is refused", async () => {
  const { windows, compositor, calls } = fakes();
  const r = await placeWindow(windows, compositor, { app: "files", workspace: 2 }, quick);
  assert.equal(r.ok, true);
  assert.deepEqual(calls.find((c) => c[0] === "vswitch/send-view")[1], { x: 1, y: 0, "view-id": 7 });
  const bad = await placeWindow(windows, compositor, { app: "files", workspace: 5 }, quick);
  assert.equal(bad.code, "NO_SUCH_WORKSPACE");
});

test("keep on top uses the compositor's always-on-top action for the matched view", async () => {
  const { windows, compositor, calls } = fakes();
  const r = await placeWindow(windows, compositor, { app: "files", onTop: true }, quick);
  assert.equal(r.ok, true);
  assert.deepEqual(calls.find((c) => c[0] === "wm-actions/set-always-on-top")[1], { view_id: 7, state: true });
});

test("helpers: view by title then app id, workspace cells row by row, halves", () => {
  assert.equal(viewFor([{ id: 2, title: "Other", appId: "org.appmage.Files" }, { id: 3, title: "Files" }], { title: "Files", appId: "org.appmage.Files" }).id, 3);
  assert.deepEqual(workspaceCell(4, 3, 2), { x: 0, y: 1 });
  assert.equal(workspaceCell(7, 3, 2), null);
  assert.deepEqual(halfOf({ x: 0, y: 0, width: 1001, height: 500 }, "right"), { x: 501, y: 0, width: 500, height: 500 });
});

test("a size at an anchor: centred, docked right with a margin, never bigger than the work area (STUDIO-capture)", async () => {
  const { windows, compositor } = fakes();
  const centred = await placeWindow(windows, compositor, { app: "files", rect: { width: 1100, height: 760, align: "center" } }, quick);
  assert.equal(centred.ok, true, JSON.stringify(centred));
  assert.deepEqual(centred.geometry, { x: 218, y: 72, width: 1100, height: 760 });
  const docked = await placeWindow(windows, compositor, { app: "files", rect: { width: 400, height: 760, align: "middle-right", margin: 24 } }, quick);
  assert.deepEqual(docked.geometry, { x: 1536 - 24 - 400, y: 72, width: 400, height: 760 });
  const huge = await placeWindow(windows, compositor, { app: "files", rect: { width: 4000, height: 3000, align: "center" } }, quick);
  assert.deepEqual(huge.geometry, { x: 0, y: 40, width: 1536, height: 824 });
  const neither = await placeWindow(windows, compositor, { app: "files", rect: { width: 400, height: 300 } }, quick);
  assert.equal(neither.code, "INVALID_INPUT");
});
