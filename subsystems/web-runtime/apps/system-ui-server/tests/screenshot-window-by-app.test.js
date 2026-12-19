// A window screenshot names the app ("screenshot just the files window"); the window's
// rectangle is looked up by the RPC, not computed by the model.
import test from "node:test";
import assert from "node:assert/strict";

test("a window screenshot finds the named app's window, and says so when none is open", async () => {
  const { default: SystemRpc } = await import("../src/server/rpc/SystemRpc.js");
  const rpc = Object.create(SystemRpc.prototype);
  const views = [{ appId: "org.appmage.Files", title: "Home - Files", x: 1300, y: 40, localX: 10, localY: 40, width: 800, height: 600, mapped: true }];
  rpc.appServer = { getService: async (name) => ({
    AppMageCompositorService: { listViews: async () => views },
    OSIdentityService: { requireCurrentUser: () => { throw Object.assign(new Error("stop here"), { code: "STOP" }); } },
  })[name] };
  const missing = await rpc.captureScreenshot({ type: "window", app: "org.appmage.TextEditor" }).catch((e) => ({ code: e.code }));
  assert.equal(missing.code, "WINDOW_NOT_FOUND");
  // Found: the capture goes on with the window's rectangle (stopped at the identity lookup here).
  const found = await rpc.captureScreenshot({ type: "window", app: "Files" }).catch((e) => ({ code: e.code }));
  assert.notEqual(found.code, "WINDOW_NOT_FOUND");
  assert.notEqual(found.code, "SCREENSHOT_REGION_REQUIRED");
});
