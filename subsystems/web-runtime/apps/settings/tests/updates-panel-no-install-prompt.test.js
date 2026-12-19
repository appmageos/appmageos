// cloud-try-compute-pool.md §14.4: a live machine whose profile turned installing off never suggests
// installing AppMageOS in Settings › Updates; an ordinary live machine still does.
import test from "node:test";
import assert from "node:assert/strict";
import { ownGlobals } from "./helpers/own-globals.js";

ownGlobals({ window: {} });
const { default: UpdatesPanel } = await import("../src/client/components/panels/UpdatesPanel.js");

async function render(off) {
  const shell = {
    elevationToken: null, t: (s) => s, escapeHtml: (s) => String(s), log: { warn() {} },
    async rpc(m) {
      if (m === "OSElevationRpc.getStatus") return { canAttemptElevation: true };
      if (m === "UpdateRpc.getStatus") return { state: "IDLE", mode: "live", runningVersion: "0.3.0" };
      if (m === "UpdateRpc.getPreferences") return { preferences: {} };
      if (m === "UpdateRpc.getHistory") return { history: [] };
      if (m === "MachinePolicyRpc.getRestrictions") return { lease: null, off };
      return { ok: true };
    },
  };
  const container = { innerHTML: "", querySelectorAll: () => [], querySelector: () => null };
  const p = new UpdatesPanel();
  await p.render(shell, container); p.destroy();
  return container.innerHTML;
}

test("installing turned off: no 'Install AppMageOS' prompt", async () => {
  const html = await render([{ feature: "installer", words: "Installing AppMageOS is turned off on this computer." }]);
  assert.doesNotMatch(html, /Install AppMageOS/);
  assert.match(html, /Updates aren't available on this computer\./);
});

test("an ordinary live machine still suggests installing", async () => {
  assert.match(await render([]), /Install AppMageOS to receive updates\./);
});
