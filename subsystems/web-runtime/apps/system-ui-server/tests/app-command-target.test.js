// 2026-12-06: an app's part hosted on a shell surface (Quick Look in the system overlay)
// registers its commands there; `do app:org.appmage.Files:files.quicklook.go` opened Files and
// failed with APP_NOT_READY because only the Files window was looked at.
import test from "node:test";
import assert from "node:assert/strict";
import { AppCommandTarget } from "../src/server/ai/catalogue/AppCommandTarget.js";

function server(targets) {
  const launched = [];
  const appServer = { getService: async (name) => name === "UiControllerService"
    ? { allTargets: () => targets }
    : { launchApp: async (appId) => { launched.push(appId); return { success: true }; } } };
  return { appServer, launched };
}
const overlay = { surface: "shell:system_overlay", appId: "org.appmage.Desktop", readinessPhase: "ready", windowInstanceId: "w", controllerInstanceId: "c", generation: 3,
  commands: [{ id: "files.quicklook.go" }] };

test("a command hosted on a shell surface is run there, without opening the app", async () => {
  const { appServer, launched } = server([overlay]);
  const out = await new AppCommandTarget(appServer, { timeoutMs: 50, pollMs: 10 }).resolve("org.appmage.Files", "files.quicklook.go", { surface: "shell:system_overlay" });
  assert.equal(out.target.surface, "shell:system_overlay");
  assert.equal(out.launched, false);
  assert.deepEqual(launched, []);
});

test("a shell-hosted command that is not loaded says so and opens nothing", async () => {
  const { appServer, launched } = server([]);
  await assert.rejects(new AppCommandTarget(appServer, { timeoutMs: 50, pollMs: 10 }).resolve("org.appmage.Files", "files.quicklook.go", { surface: "shell:system_overlay" }), { code: "SURFACE_NOT_READY" });
  assert.deepEqual(launched, []);
});

test("an app's own window still wins, and an ordinary command still opens its app", async () => {
  const own = { ...overlay, surface: "app:files", appId: "org.appmage.Files", updatedAt: 1 };
  const { appServer } = server([overlay, own]);
  const out = await new AppCommandTarget(appServer).resolve("org.appmage.Files", "files.quicklook.go");
  assert.equal(out.target.surface, "app:files");
  const none = server([]);
  await assert.rejects(new AppCommandTarget(none.appServer, { timeoutMs: 30, pollMs: 10 }).resolve("org.appmage.Calculator", "calculator.mode"), { code: "APP_NOT_READY" });
  assert.deepEqual(none.launched, ["org.appmage.Calculator"]);
});
