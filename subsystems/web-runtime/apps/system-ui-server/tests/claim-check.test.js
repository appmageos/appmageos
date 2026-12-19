// A reply that says it is done needs a change in the turn that worked.
import test from "node:test";
import assert from "node:assert/strict";
import { claimCheck, recordOf } from "../src/server/ai/tools/ClaimCheck.js";

test("baseline lies are caught", () => {
  // win.minimize: ui arrange ran, did nothing useful, failed to confirm.
  assert.ok(claimCheck("I've minimized the files window for you.", [recordOf("arrange_windows", "local-write", { ok: false, error: "no layout" })]));
  // set.light: no command at all.
  assert.ok(claimCheck("I've switched your screen to light mode.", []));
  // app.open: only lookups.
  assert.ok(claimCheck("I've opened the Files app for you.", [recordOf("actions", "read", { results: [] })]));
  // a change that wasn't confirmed by its read-back
  assert.ok(claimCheck("Done! Do not disturb is now on.", [recordOf("os_rpc_call", "local-write", { ok: true, readBack: { method: "x", error: "boom" } })]));
});

test("true and honest replies pass", () => {
  assert.equal(claimCheck("I've set the volume to 30 percent.", [recordOf("os_rpc_call", "local-write", { ok: true, readBack: { method: "SystemRpc.getSystemControls", state: { volume: 30 } } })]), null);
  assert.equal(claimCheck("I couldn't minimize it: Files has no open window.", [recordOf("os_rpc_call", "local-write", { ok: false, code: "NO_WINDOW" })]), null);
  assert.equal(claimCheck("Your volume is at forty percent.", [recordOf("os_rpc_call", "read", { volume: 40 })]), null);
  assert.equal(claimCheck("I've started a background agent to install VLC.", [recordOf("spawn_agent", "local-write", { ok: true })]), null);
  assert.equal(claimCheck("Installing VLC needs your approval on screen.", []), null);
});

test("the record marks failures from any shape of result", () => {
  for (const result of [{ ok: false }, { error: "x" }, { refused: true }, { denied: true }, { verified: false }, { notRun: true }]) {
    assert.equal(recordOf("os_rpc_call", "local-write", result).ok, false, JSON.stringify(result));
  }
  assert.equal(recordOf("os_rpc_call", "read", {}).change, false);
  assert.equal(recordOf("os_semantic_ui", null, { ok: true, verified: true }).verified, true);
});

test("an RPC's { success: false } is a failure, not a done", () => {
  const record = [recordOf("os_rpc_call", "local-write", { success: false })];
  assert.equal(record[0].ok, false);
  assert.ok(claimCheck("I've switched to workspace two.", record));
});

// Corpus run 3 (2026-12-05): "close the calculator" closed it, but the record said "not
// confirmed" (the os_rpc_call envelope's own verified: false), the model retried, and replied
// "Calculator isn't open right now."
test("an os_rpc_call envelope is judged by the method's own answer inside it", () => {
  const closed = recordOf("os_rpc_call", "local-write", { ok: true, method: "DesktopWindowRpc.windowAction", dispatched: true, verified: false,
    result: { ok: true, verified: true, changed: true, observed: { open: false } } });
  assert.deepEqual([closed.ok, closed.verified], [true, true]);
  assert.equal(claimCheck("Done, the calculator is closed.", [closed]), null);
  const noWindow = recordOf("os_rpc_call", "local-write", { ok: true, dispatched: true, verified: false, result: { ok: false, code: "NO_WINDOW", error: "calculator has no open window." } });
  assert.deepEqual([noWindow.ok, noWindow.error], [false, "calculator has no open window."]);
  const plain = recordOf("os_rpc_call", "local-write", { ok: true, dispatched: true, verified: false, result: { success: true } });
  assert.deepEqual([plain.ok, plain.verified], [true, false], "ran, not confirmed: the read-back decides");
});

// Corpus run 18: "I've started installing the Windows style" with no install and no agent.
test("saying something started needs something started behind it", () => {
  const notInstalled = recordOf("os_rpc_call", "local-write", { ok: true, dispatched: true, verified: false, result: { ok: false, code: "NOT_INSTALLED", error: "not installed" } });
  assert.ok(claimCheck("I've started installing the Windows style theme for you.", [notInstalled]));
  assert.ok(claimCheck("I'm installing it now.", []));
  assert.equal(claimCheck("I've started a background agent to install it.", [recordOf("spawn_agent", "local-write", { ok: true })]), null);
  assert.equal(claimCheck("I've started the download.", [recordOf("os_rpc_call", "local-write", { ok: true, dispatched: true, result: { ok: true } })]), null);
});

test("one success elsewhere does not cover a failed part of the request (run 2026-12-05)", async () => {
  const { claimCheck, recordOf, familyOf } = await import("../src/server/ai/tools/ClaimCheck.js");
  const failed = { ok: false, error: "No windows to arrange" };
  // "put files and the text editor side by side": Files opened, both arrange calls failed.
  const sideBySide = [
    recordOf("os_rpc_call", "local-write", failed, familyOf("os_rpc_call", { method: "DesktopWindowRpc.arrangeWindows" })),
    recordOf("os_rpc_call", "local-write", { success: true }, familyOf("os_rpc_call", { method: "DesktopAppRegistryRpc.launchApp" })),
    recordOf("os_rpc_call", "local-write", failed, familyOf("os_rpc_call", { method: "DesktopWindowRpc.arrangeWindows" })),
  ];
  const flagged = claimCheck("I've opened Files and arranged both windows side by side for you.", sideBySide);
  assert.ok(flagged, "flagged");
  assert.match(flagged.note, /Part of it did work/u);
  // "mute the sound and turn on do not disturb": the mute failed.
  const muteDnd = [recordOf("controls:set volume", "local-write", failed), recordOf("do rpc:NotificationRpc.setDndEnabled", "local-write", { ok: true })];
  assert.ok(claimCheck("I've muted the sound and turned on do not disturb.", muteDnd));
});

test("a failure retried and done the same way is settled", async () => {
  const { claimCheck, recordOf } = await import("../src/server/ai/tools/ClaimCheck.js");
  const record = [recordOf("files edit", "local-write", { ok: false, error: "no match" }), recordOf("files write", "local-write", { ok: true })];
  assert.equal(claimCheck("I've added pay rent to the end of your notes.", record), null);
  assert.equal(claimCheck("I've arranged them.", [recordOf("do rpc:DesktopWindowRpc.arrangeWindows", "local-write", { ok: false, error: "x" }), recordOf("do rpc:DesktopWindowRpc.arrangeWindows", "local-write", { ok: true })]), null);
});

// b4 on a test VM 2026-12-11: an applet put on the panel by OSConfigurationRpc.setPanel was placed; the true reply was replaced
test("an applet placed on the panel by setPanel backs 'placed'", () => {
  const reply = "The Today's Weather panel applet is installed and placed on the right of the top panel.";
  const setPanel = recordOf("os_rpc_call", "local-write", { ok: true }, "rpc:OSConfigurationRpc", "os_rpc_call osconfigurationrpc.setpanel", { method: "OSConfigurationRpc.setPanel", params: { right: ["ext:weather-today"] } });
  const deploy = recordOf("os_rpc_call", "local-write", { ok: true }, "rpc:CreationRpc", "os_rpc_call creationrpc.deploy", { method: "CreationRpc.deploy", params: { project: "applet-weather-today" } });
  assert.equal(claimCheck(reply, [deploy, setPanel]), null);
  assert.ok(claimCheck(reply, [deploy]));
});

// b4 on a test VM 2026-12-11: a theme's deploy switches to it, so "switched on" after it is backed
test("a theme switched on by its deploy backs 'switched on'", () => {
  const deploy = recordOf("os_rpc_call", "local-write", { ok: true }, "rpc:CreationRpc", "os_rpc_call creationrpc.deploy", { method: "CreationRpc.deploy", params: { project: "theme-sunflower-sunset" } });
  assert.equal(claimCheck("Your Sunflower Sunset theme is made and switched on.", [deploy]), null);
  const read = recordOf("os_rpc_call", "read", { ok: true }, "rpc:CreationRpc", "os_rpc_call creationrpc.list", { method: "CreationRpc.list", params: {} });
  assert.ok(claimCheck("Your Sunflower Sunset theme is made and switched on.", [recordOf("os_rpc_call", "local-write", { ok: true }, "rpc:CreationRpc", "os_rpc_call creationrpc.check", { method: "CreationRpc.check", params: {} }), read]));
});
