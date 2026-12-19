// The logout / restart / shutdown dialog for busy work. The dialog service returns the
// chosen action's value (or the select's value) as a string and null for Cancel (live 2026-12-06:
// reading only {action} turned every answer into Cancel).
import test from "node:test";
import assert from "node:assert/strict";
import { SessionEndPrompt, describeGroups, chosen } from "../src/client/components/desktop/SessionEndPrompt.js";

const request = { requestId: "se-1", action: "reboot", groups: [
  { app: "org.appmage.Files", appName: "Files", activities: [{ id: "c", label: "Copy photos", kind: "interrupts", policy: "lost" }] },
  { app: "org.appmage.TextEditor", appName: "Text Editor", activities: [{ id: "d", label: "notes.md", kind: "unsaved", policy: "lost" }] },
] };

function prompt(answers) {
  const calls = [];
  const dialogs = [];
  const host = {
    log: { warn() {} },
    t: (s) => s,
    rpc: async (method, params) => { calls.push([method, params]); return method.endsWith("claim") ? { claimed: true, request } : { ok: true }; },
    showDialog: async (type, message, options) => { dialogs.push({ type, message, options }); return answers.shift(); },
  };
  return { p: new SessionEndPrompt(host), calls, dialogs };
}

test("the dialog lists the work by app with what happens to each", () => {
  const text = describeGroups(request.groups);
  assert.match(text, /Files:\n  • Copy photos — will be stopped/);
  assert.match(text, /Text Editor:\n  • notes\.md — unsaved changes will be lost/);
});

test("Cancel (null) decides cancel; nothing else is asked", async () => {
  const { p, calls, dialogs } = prompt([null]);
  await p.show({ requestId: "se-1" });
  assert.equal(dialogs[0].options.title, "Restart?");
  assert.deepEqual(dialogs[0].options.actions.map((a) => a.value), ["cancel", "when-done", "now"]);
  assert.deepEqual(calls.at(-1), ["SessionEndRpc.decide", { requestId: "se-1", decision: "cancel" }]);
});

test("Do it anyway and When these finish (with a time limit) reach the server", async () => {
  const now = prompt(["now"]);
  await now.p.show({ requestId: "se-1" });
  assert.deepEqual(now.calls.at(-1)[1], { requestId: "se-1", decision: "now" });

  const later = prompt(["when-done", "15"]);
  await later.p.show({ requestId: "se-1" });
  assert.deepEqual(later.calls.at(-1)[1], { requestId: "se-1", decision: "when-done", deadlineMinutes: 15 });

  const noLimit = prompt(["when-done", "0"]);
  await noLimit.p.show({ requestId: "se-1" });
  assert.deepEqual(noLimit.calls.at(-1)[1], { requestId: "se-1", decision: "when-done" });

  const backedOut = prompt(["when-done", null]);
  await backedOut.p.show({ requestId: "se-1" });
  assert.deepEqual(backedOut.calls.at(-1)[1], { requestId: "se-1", decision: "cancel" });
});

test("a request another surface claimed is not shown", async () => {
  const { p, dialogs } = prompt([]);
  p.host.rpc = async () => ({ claimed: false });
  assert.equal(await p.show({ requestId: "se-2" }), null);
  assert.equal(dialogs.length, 0);
  assert.equal(chosen({ action: "confirm", payload: { value: "30" } }), "30");
});

// Suspend while a remote session is connected: warned, and the person can still go ahead.
test("a remote-session Suspend asks Cancel / Suspend anyway and never offers When these finish", async () => {
  const suspendRequest = { requestId: "se-2", action: "suspend", reason: "remote", groups: [] };
  const run = async (answer) => {
    const calls = [];
    const dialogs = [];
    const host = { log: { warn() {} }, t: (s) => s,
      rpc: async (method, params) => { calls.push([method, params]); return method.endsWith("claim") ? { claimed: true, request: suspendRequest } : { ok: true }; },
      showDialog: async (type, message, options) => { dialogs.push({ type, message, options }); return answer; } };
    await new SessionEndPrompt(host).show({ requestId: "se-2" });
    return { calls, dialogs };
  };
  const anyway = await run("now");
  assert.equal(anyway.dialogs.length, 1);
  assert.equal(anyway.dialogs[0].options.title, "Suspend?");
  assert.match(anyway.dialogs[0].message, /stops remote access/u);
  assert.equal(anyway.dialogs[0].options.humanOnly, true);
  assert.deepEqual(anyway.dialogs[0].options.actions.map((a) => a.value), ["cancel", "now"]);
  assert.deepEqual(anyway.calls.at(-1), ["SessionEndRpc.decide", { requestId: "se-2", decision: "now" }]);
  const cancelled = await run(null);
  assert.deepEqual(cancelled.calls.at(-1), ["SessionEndRpc.decide", { requestId: "se-2", decision: "cancel" }]);
});
