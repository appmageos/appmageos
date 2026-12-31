// Settings › Updates: Download and Cancel change the system for everyone, so each asks for an administrator
// first; someone who is not one reads who can do it instead of a button that cannot work. Restart now works at
// once for the person alone at the computer; an administrator is asked only when Root1 says so.
import test from "node:test";
import assert from "node:assert/strict";
import { ownGlobals } from "./helpers/own-globals.js";

ownGlobals({ window: {} });
const { default: UpdatesPanel } = await import("../src/client/components/panels/UpdatesPanel.js");

async function press(state, act, { administrator = true, answer = "ELEV", others = false, startProgram = "own" } = {}) {
  const calls = [];
  const shell = {
    elevationToken: null, t: (s) => s, escapeHtml: (s) => String(s), log: { warn() {} },
    async ensureElevated() { calls.push(["asked"]); if (!answer) throw new Error("not granted"); return answer; },
    async rpc(m, p, o) {
      if (m === "OSElevationRpc.getStatus") return { canAttemptElevation: administrator };
      if (m === "UpdateRpc.getStatus") return { state, targetVersion: "0.3.1", runningVersion: "0.3.0", startProgram };
      if (m === "UpdateRpc.getPreferences") return { preferences: {} };
      if (m === "UpdateRpc.getHistory") return { history: [] };
      calls.push([m, o?.elevationToken || null]);
      if (others && m === "UpdateRpc.applyNow" && !o?.elevationToken) throw new Error("needs an administrator of this computer");
      return { ok: true };
    },
  };
  let click;
  const container = { innerHTML: "", querySelectorAll: (sel) => (sel === "[data-act]" && container.innerHTML.includes(`data-act="${act}"`)
    ? [{ dataset: { act }, addEventListener: (_e, f) => { click = f; } }] : []) };
  const panel = new UpdatesPanel();
  await panel.render(shell, container);
  const html = container.innerHTML, shown = Boolean(click);
  await click?.(); panel.destroy();
  return { calls, html, shown, after: container.innerHTML };
}

const ACTS = [["AVAILABLE", "download", "UpdateRpc.startUpdate"], ["VERIFYING", "cancel", "UpdateRpc.cancelUpdate"]];

test("each change asks an administrator first and carries the approval", async () => {
  for (const [state, act, rpc] of ACTS) assert.deepEqual((await press(state, act)).calls, [["asked"], [rpc, "ELEV"]], act);
});

test("the page says when another system's start-up program is left as it is", async () => {
  assert.match((await press("IDLE", "check", { startProgram: "other-system" })).html, /updates-start-program[\s\S]+Another system on this computer/);
  assert.match((await press("IDLE", "check", { startProgram: "unreadable" })).html, /updates-start-program[\s\S]+could not check the start-up program/);
  assert.doesNotMatch((await press("IDLE", "check")).html, /updates-start-program/);
});

test("without the approval nothing is sent", async () => {
  for (const [state, act] of ACTS) assert.deepEqual((await press(state, act, { answer: null })).calls, [["asked"]], act);
});

test("restarting asks nobody when the person is alone, and an administrator when someone else is signed in", async () => {
  const now = ["UpdateRpc.applyNow", null];
  assert.deepEqual((await press("READY_TO_RESTART", "apply")).calls, [now]);
  assert.deepEqual((await press("READY_TO_RESTART", "apply", { administrator: false })).calls, [now]);
  assert.deepEqual((await press("READY_TO_RESTART", "apply", { others: true })).calls, [now, ["asked"], ["UpdateRpc.applyNow", "ELEV"]]);
  const standard = await press("READY_TO_RESTART", "apply", { others: true, administrator: false });
  assert.deepEqual(standard.calls, [now]);
  assert.match(standard.after.split("Automatic updates")[0], /An administrator must unlock Settings to change this\./);
});

test("someone who is not an administrator reads who can do it, and can still check for updates", async () => {
  for (const [state, act] of ACTS) {
    const { html, shown } = await press(state, act, { administrator: false });
    assert.equal(shown, false, act);
    assert.match(html.split("Automatic updates")[0], /An administrator must unlock Settings to change this\./);
  }
  assert.deepEqual((await press("IDLE", "check", { administrator: false })).calls, [["UpdateRpc.checkNow", null]]);
});
