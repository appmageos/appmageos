// Settings › Updates: automatic-update preferences are machine-wide, so they are locked with the
// other administrator settings until Settings is unlocked; unlocked they save
// with the unlock's approval and no further prompt.
import test from "node:test";
import assert from "node:assert/strict";
import { ownGlobals } from "./helpers/own-globals.js";

ownGlobals({ window: {} });
const { default: UpdatesPanel } = await import("../src/client/components/panels/UpdatesPanel.js");

function panel({ unlocked, administrator = true }) {
  const calls = [];
  const shell = {
    elevationToken: unlocked ? "ELEV-UNLOCK" : null,
    t: (s) => s, escapeHtml: (s) => String(s), log: { warn() {} },
    async rpc(m, p, o) {
      calls.push([m, p, o?.elevationToken || null]);
      if (m === "OSElevationRpc.getStatus") return { canAttemptElevation: administrator };
      if (m === "UpdateRpc.getStatus") return { state: "IDLE", runningVersion: "0.2.1" };
      if (m === "UpdateRpc.getPreferences") return { preferences: { checkAutomatically: true } };
      if (m === "UpdateRpc.getHistory") return { history: [] };
      return { ok: true };
    },
  };
  const listeners = [];
  const container = { innerHTML: "", querySelectorAll: (sel) => {
    if (sel !== "[data-pref]") return [];
    return [{ dataset: { pref: "check" }, checked: false, addEventListener: (_e, f) => listeners.push(f) }];
  } };
  const p = new UpdatesPanel();
  return { p, shell, container, calls, listeners };
}

test("locked: the preference switches are disabled with the lock", async () => {
  const { p, shell, container } = panel({ unlocked: false });
  await p.render(shell, container); p.destroy();
  assert.match(container.innerHTML, /data-pref="check" checked disabled/);
  assert.match(container.innerHTML, /updates-locked[^]*Unlock Settings to change this\./);
});

test("a non-administrator is told an administrator must unlock", async () => {
  const { p, shell, container } = panel({ unlocked: false, administrator: false });
  await p.render(shell, container); p.destroy();
  assert.match(container.innerHTML, /An administrator must unlock Settings to change this\./);
  assert.doesNotMatch(container.innerHTML, /data-act="unlock-settings"/);
});

test("locked, a change sends nothing; unlocked, it carries the unlock's approval", async () => {
  const locked = panel({ unlocked: false });
  await locked.p.render(locked.shell, locked.container); locked.p.destroy();
  locked.p._retired = false;
  await locked.listeners[0]();
  assert.equal(locked.calls.filter(([m]) => m === "UpdateRpc.setPreferences").length, 0);

  const open = panel({ unlocked: true });
  await open.p.render(open.shell, open.container); open.p.destroy();
  assert.doesNotMatch(open.container.innerHTML, /disabled/);
  open.p._retired = false;
  await open.listeners[0]();
  assert.deepEqual(open.calls.filter(([m]) => m === "UpdateRpc.setPreferences").map((c) => c[2]), ["ELEV-UNLOCK"]);
});
