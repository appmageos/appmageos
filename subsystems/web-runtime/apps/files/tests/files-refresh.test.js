import test from "node:test";
import assert from "node:assert/strict";
import { FilesModel } from "../src/client/FilesModel.js";

function fixture(afterRefresh) {
  const app = { destroyed: false, browser: {}, sidebar: {}, breadcrumbs: {}, activeTabId: "owned-tab", currentPath: "/owned-folder", _workspaceLoadId: 1,
    workspaceLoadState: { tabId: "owned-tab", directoryPath: "/owned-folder", loadId: 1, phase: "ready", entryCount: 0 },
    async refreshWorkspace() {
      this._workspaceLoadId = 3;
      // Explicit refresh #2 was superseded by a watch-triggered listing #3.
      this.workspaceLoadState = { tabId: "owned-tab", directoryPath: "/owned-folder", loadId: 3, phase: "loading", entryCount: null };
      setTimeout(() => afterRefresh(this), 10);
    } };
  return { app, model: new FilesModel({ app }) };
}

test("Refresh waits for a newer watch listing of the same tab/folder instead of returning loading", async () => {
  const { model } = fixture(app => { app.workspaceLoadState = { ...app.workspaceLoadState, phase: "ready", entryCount: 2 }; });
  const result = await model.refresh();
  assert.equal(result.phase, "ready"); assert.equal(result.loadId, 3); assert.equal(result.advanced, true);
  assert.equal(result.tabId, "owned-tab"); assert.equal(result.directoryPath, "/owned-folder"); assert.equal(result.entryCount, 2);
});

test("Refresh cannot adopt a different folder/tab while its listing is pending", async () => {
  const { model } = fixture(app => {
    app.activeTabId = "different-tab"; app.currentPath = "/different-folder";
    app.workspaceLoadState = { tabId: app.activeTabId, directoryPath: app.currentPath, loadId: 4, phase: "ready", entryCount: 0 };
  });
  await assert.rejects(model.refresh(), { code: "STALE_TARGET" });
});

test("A failed superseding refresh is not reported as a completed empty directory", async () => {
  const { model } = fixture(app => { app.workspaceLoadState = { ...app.workspaceLoadState, phase: "failed" }; });
  await assert.rejects(model.refresh(), { code: "TARGET_NOT_FOUND" });
});
