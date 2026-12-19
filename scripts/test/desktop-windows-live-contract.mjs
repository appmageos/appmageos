// Uses existing structured window RPCs, not DOM clicks. Only an owned fresh Terminal is mutated.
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
const instance = `desktop-window-test-${crypto.randomUUID()}`;
const appId = "org.appmage.Terminal";
const before = await rpc("DesktopWindowRpc.listWindows");
const previousActive = before.find(item => item.active);
assert.equal(before.some(item => item.windowInstanceId === instance), false);
let target;
let compositorId;
let nativeIncarnation;
const evidence = [];
async function waitFor(probe, message, timeout = 15000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await probe();
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(message);
}
async function ownedWindow() {
  const matches = (await rpc("DesktopWindowRpc.listWindows")).filter(item => item.appId === appId && item.windowInstanceId === instance);
  assert.ok(matches.length <= 1, "AMBIGUOUS_TARGET: owned compositor window");
  const win = matches[0];
  if (win && compositorId !== undefined) assert.equal(win.id, compositorId, "STALE_TARGET: compositor incarnation changed");
  if (win && nativeIncarnation !== undefined) assert.equal(win.nativeIncarnation, nativeIncarnation, "STALE_TARGET: native incarnation changed");
  return win;
}
async function incarnation() {
  const response = await cli(["ui", "semantic", JSON.stringify(target), "command", "app.state.read", "--value", JSON.stringify({ id: "terminal.state" })]);
  assert.equal(semanticResult(response, target, "app.state.read").data.value.ready, true);
}
try {
  await rpc("DesktopAppRegistryRpc.launchApp", { id: appId, startupIntent: "new", windowInstanceId: instance });
  target = await waitFor(async () => {
    const matches = (await cli(["ui", "surfaces"])).filter(item => item.appId === appId && item.windowInstanceId === instance);
    assert.ok(matches.length <= 1, "AMBIGUOUS_TARGET: owned UI");
    if (matches[0]?.readinessPhase !== "ready") return null;
    return Object.fromEntries(["appId", "surface", "windowInstanceId", "controllerInstanceId", "generation"].map(key => [key, matches[0][key]]));
  }, "Owned Terminal did not become ready");
  const first = await waitFor(ownedWindow, "Owned Terminal compositor identity missing");
  compositorId = first.id;
  assert.equal(typeof first.nativeIncarnation, "string", "Installed bridge does not expose native incarnation; sync required");
  assert.ok(first.nativeIncarnation.length > 0);
  nativeIncarnation = first.nativeIncarnation;
  await assert.rejects(rpc("DesktopWindowRpc.performAction", { id: compositorId, action: "maximize", expectedIncarnation: `stale-${nativeIncarnation}` }),
    error => /STALE_TARGET/.test(error.stderr || error.message));
  assert.equal((await ownedWindow()).maximized, first.maximized, "Stale native lock must not mutate the window");
  evidence.push({ negative: "stale-native-lock", unchanged: true });
  for (const [action, key, value] of [
    ["maximize", "maximized", true], ["unmaximize", "maximized", false],
    ["fullscreen", "fullscreen", true], ["unfullscreen", "fullscreen", false],
    ["minimize", "minimized", true], ["unminimize", "minimized", false], ["activate", "active", true]
  ]) {
    await incarnation(); assert.ok(await ownedWindow(), "TARGET_NOT_FOUND: owned window");
    const dispatched = await rpc("DesktopWindowRpc.performAction", { id: compositorId, action, expectedIncarnation: nativeIncarnation });
    assert.equal(dispatched.phase, "dispatched");
    assert.equal(dispatched.verified, false, "Native dispatch is not post-state verification");
    const actual = await waitFor(async () => { const win = await ownedWindow(); return win?.[key] === value ? win : null; }, `${action}: compositor state did not change`);
    await incarnation(); evidence.push({ action, key, value: actual[key], compositorId });
  }
} finally {
  const win = await ownedWindow();
  if (win) {
    if (target) await incarnation();
    await rpc("DesktopWindowRpc.performAction", { id: win.id, action: "close", ...(win.nativeIncarnation ? { expectedIncarnation: win.nativeIncarnation } : {}) });
    await waitFor(async () => !(await ownedWindow()), "Owned test window did not close");
  }
  if (previousActive) {
    const current = (await rpc("DesktopWindowRpc.listWindows")).find(item => item.id === previousActive.id && item.appId === previousActive.appId && item.windowInstanceId === previousActive.windowInstanceId);
    if (current) await rpc("DesktopWindowRpc.performAction", { id: current.id, action: "activate", ...(current.nativeIncarnation ? { expectedIncarnation: current.nativeIncarnation } : {}) });
  }
}
process.stdout.write(`${JSON.stringify({ ok: true, scope: "owned window lifecycle with native incarnation lock and stale rejection", target, nativeIncarnation, evidence }, null, 2)}\n`);
