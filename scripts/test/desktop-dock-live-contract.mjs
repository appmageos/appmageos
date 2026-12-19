// Reorders existing pins only, verifies backend/live dock, and restores the original list.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import assert from "node:assert/strict";
import { semanticResult } from "./appmage-live-lib.mjs";
const exec = promisify(execFile);
const uid = process.argv[2];
assert.match(uid || "", /^\d+$/, "Explicit session UID required");
async function cli(args) {
  const { stdout } = await exec("os-cfg", [...args, "--uid", uid], { timeout: 30000, maxBuffer: 1024 * 1024 });
  return JSON.parse(stdout);
}
const rpc = (method, params = {}) => cli(["rpc", "call", method, "--params-base64", Buffer.from(JSON.stringify(params)).toString("base64url")]);
const surfaces = await cli(["ui", "surfaces"]);
const matches = surfaces.filter(item => item.surface === "shell:panel");
assert.equal(matches.length, 1, "AMBIGUOUS_TARGET: require one panel");
assert.equal(matches[0].readinessPhase, "ready");
const target = Object.fromEntries(["surface", "controllerInstanceId", "generation"].map(key => [key, matches[0][key]]));
const initial = await rpc("DesktopWindowRpc.getPinnedAppIds");
assert.ok(Array.isArray(initial) && initial.length >= 2, "Need at least two existing pins for a restored reorder test");
const changed = [...initial]; [changed[0], changed[1]] = [changed[1], changed[0]];
const originalSettings = await rpc("OSConfigurationRpc.getSettings", { name: "dock" });
async function verify(expected) {
  assert.deepEqual(await rpc("DesktopWindowRpc.getPinnedAppIds"), expected, "backend pin order");
  const persisted = await rpc("OSConfigurationRpc.getSettings", { name: "dock" });
  assert.deepEqual(persisted.pinnedAppIds, expected, "persisted pin order");
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const response = await cli(["ui", "semantic", JSON.stringify(target), "command", "app.state.read", "--value", JSON.stringify({ id: "desktop.panel.state" })]);
    const state = semanticResult(response, target, "app.state.read").data.value;
    const dock = state.applets.find(item => item.dock)?.dock;
    if (dock && JSON.stringify(dock.pinnedAppIds) === JSON.stringify(expected)) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error("Mounted dock pin order did not match persisted settings");
}
try {
  assert.deepEqual(await rpc("DesktopWindowRpc.getPinnedAppIds"), initial, "Pins changed before the test started");
  assert.equal((await rpc("DesktopWindowRpc.setPinnedAppIds", changed)).success, true);
  await verify(changed);
} finally {
  const current = await rpc("DesktopWindowRpc.getPinnedAppIds");
  assert.ok([JSON.stringify(initial), JSON.stringify(changed)].includes(JSON.stringify(current)), "STALE_TARGET: another actor changed pins; refusing to overwrite their changes");
  await rpc("DesktopWindowRpc.setPinnedAppIds", initial);
  await verify(initial);
}
const finalSettings = await rpc("OSConfigurationRpc.getSettings", { name: "dock" });
const { pinnedAppIds: _beforePins, ...beforeOther } = originalSettings;
const { pinnedAppIds: _afterPins, ...afterOther } = finalSettings;
assert.deepEqual(afterOther, beforeOther, "Other dock settings unchanged");
process.stdout.write(`${JSON.stringify({ ok: true, scope: "existing pins reordered and restored, persisted and live state verified", target, pinCount: initial.length }, null, 2)}\n`);
