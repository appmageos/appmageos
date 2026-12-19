// 2026-12-10 default, showcase s04b take 4: "open my Downloads folder" was answered "I've opened your
// downloads folder" the moment Files was launched, while its window still read "Opening application…".
// An Assistant launch now waits for the window to be up (its page registered and ready) and is not
// confirmed when it is not, so the reply cannot say it opened.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { shownTarget, waitShown, withShown, waitsForShown, waitsForOwnWindow, ownWindow, waitOwnWindow } from "../src/server/helpers/app-shown.js";
import { claimCheck, recordOf } from "../src/server/ai/tools/ClaimCheck.js";

const launched = { success: true, mode: "component", component: "OsFileManagerApp", name: "Files", windowInstanceId: "shared-org.appmage.Files" };
const files = (phase) => ({ surface: "app:files", appId: "org.appmage.Files", windowInstanceId: "shared-org.appmage.Files", readinessPhase: phase });

test("the launched window counts once its page is registered and ready", () => {
  assert.equal(shownTarget([], launched), null);
  assert.equal(shownTarget([files("initializing")], launched), null);
  assert.ok(shownTarget([files("ready")], launched));
  assert.equal(shownTarget([{ ...files("ready"), windowInstanceId: "other" }], launched), null);
  assert.ok(waitsForShown(launched));
  assert.equal(waitsForShown({ success: true, mode: "native" }), false);
});

test("waiting ends when the window is up, or at the limit", async () => {
  let clock = 0;
  const opts = { timeoutMs: 12_000, pollMs: 500, now: () => clock, sleep: async (ms) => { clock += ms; } };
  const appearsAt = (t) => async () => (clock >= t ? [files("ready")] : [files("initializing")]);
  assert.deepEqual(await waitShown(appearsAt(7000), launched, opts), { shown: true, ms: 7000 });
  clock = 0;
  assert.deepEqual(await waitShown(async () => [], launched, opts), { shown: false, ms: 12_000 });
});

test("a launch whose window never showed is not a done 'opened'", () => {
  const notShown = withShown(launched, { shown: false, ms: 12_000 }, "Files");
  assert.equal(notShown.verified, false);
  assert.match(notShown.error, /Files did not show within 12 s/);
  const call = { method: "DesktopAppRegistryRpc.launchApp", params: { app: "files", filePath: "/home/u/Downloads" } };
  const record = [recordOf("os_rpc_call", "local-write", { ok: true, dispatched: true, verified: false, result: notShown }, "rpc:DesktopAppRegistryRpc", "os_rpc_call desktopappregistryrpc.launchapp", call)];
  assert.ok(claimCheck("I've opened your downloads folder.", record, { said: "Open my downloads folder." }));
  const shown = withShown(launched, { shown: true, ms: 1600 });
  const ok = [recordOf("os_rpc_call", "local-write", { ok: true, dispatched: true, verified: false, result: shown }, "rpc:DesktopAppRegistryRpc", "os_rpc_call desktopappregistryrpc.launchapp", call)];
  assert.equal(claimCheck("I've opened your downloads folder.", ok, { said: "Open my downloads folder." }), null);
});

test("launchApp waits for the window only for the Assistant", async () => {
  const src = await readFile(new URL("../src/server/rpc/DesktopAppRegistryRpc.js", import.meta.url), "utf8");
  assert.match(src, /const assistant = Boolean\(currentActor\(\) \|\| actorFrom\(context\?\.actor\)\);\n    const launch = service\.launchApp\(targetId/);
  assert.match(src, /if \(!assistant\) return result;/);
  assert.match(src, /if \(!waitsForShown\(result\)\) return result;/);
  assert.match(src, /waitOwnWindow\(\(\) => windows\.listWindows\(\)/);
  assert.match(src, /await waitShown\(\(\) => controller\.allTargets\(\)/);
  assert.match(src, /withShown\(result, seen,/);
});

// s09 on the default VM 2026-12-11: an installed app in its own window was never confirmed, so the reply said
// "I can't see its window yet"; its compositor window now confirms it
test("an app in its own window is shown once the compositor lists it; not seen leaves the launch as it was", async () => {
  const ext = { success: true, mode: "external", windowInstanceId: "app-local.me.HabitTracker", name: "Habit Tracker" };
  assert.equal(waitsForOwnWindow(ext), true);
  assert.equal(waitsForOwnWindow({ ...ext, mode: "component" }), false);
  const ids = { windowInstanceId: ext.windowInstanceId, appId: "local.me.HabitTracker", name: ext.name };
  assert.ok(ownWindow([{ title: "Habit Tracker", appId: "appmage-shell" }], ids));
  assert.ok(ownWindow([{ appId: "local.me.HabitTracker" }], ids));
  assert.equal(ownWindow([{ title: "Files", appId: "org.appmage.Files" }], ids), null);
  let t = 0; let lists = 0;
  const seen = await waitOwnWindow(async () => (++lists < 3 ? [] : [{ title: "Habit Tracker" }]), ids, { now: () => t, sleep: async (ms) => { t += ms; } });
  assert.deepEqual([seen.shown, lists], [true, 3]);
  t = 0;
  const never = await waitOwnWindow(async () => [], ids, { timeoutMs: 1000, now: () => t, sleep: async (ms) => { t += ms; } });
  assert.equal(never.shown, false);
});
