// This computer's recovery key in Settings (disk-encryption-and-home-storage.md §5.8, §7, D3):
// every Show / Make a new / Turn automatic unlock back on asks for a fresh administrator approval
// for "disk.recovery-key" (never the panel's cached unlock), the key is shown on the one reveal
// screen without Copy, and the per-home recovery key and Grow home are gone from My Account.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { ownGlobals } from "./helpers/own-globals.js";

const confirms = [];
ownGlobals({ window: { AppMageDialog: { confirm: async (text, opts) => { confirms.push([text, opts]); return true; } } } });
const { default: SecurityPanel } = await import("../src/client/components/panels/SecurityPanel.js");

const t = (s, r) => (r ? String(s).replace(/\{(\w+)\}/g, (_m, k) => r[k]) : s);
const KEY = Array.from({ length: 8 }, () => "cbdefghi").join("-");

function harness(disk = { encrypted: true, tpmBound: true, keyStored: true }) {
  const calls = [];
  const approvals = [];
  const reveals = [];
  let issued = 0;
  const shell = {
    t, escapeHtml: (s) => String(s), log: { warn() {} }, elevationToken: "cached-panel-token",
    ensureElevated: async () => { throw new Error("the recovery key must not use the panel's cached unlock"); },
    requestElevationForApp: async (app, scopes, options) => { approvals.push({ app, scopes, options }); return `fresh-${++issued}`; },
    showStatus() {},
    async rpc(method, params, options) {
      calls.push({ method, params, options });
      if (method === "DiskProtectionRpc.showRecoveryKey" || method === "DiskProtectionRpc.makeNewRecoveryKey") return { revealId: "11111111-1111-4111-8111-111111111111" };
      if (method === "RecoveryKeyRpc.take") return { recoveryKey: KEY };
      if (method === "DiskProtectionRpc.getStatus") return disk;
      return { ok: true };
    },
  };
  const panel = new SecurityPanel();
  panel.disk = disk;
  panel.administrator = true;
  panel.openReveal = async (options) => { reveals.push(options); return "closed"; };
  const container = { querySelector: () => null };
  return { panel, shell, container, calls, approvals, reveals };
}

for (const [action, method] of [["show", "DiskProtectionRpc.showRecoveryKey"], ["new", "DiskProtectionRpc.makeNewRecoveryKey"], ["reseal", "DiskProtectionRpc.turnAutomaticUnlockBackOn"]]) {
  test(`${action}: a fresh disk.recovery-key approval each time, passed to ${method}`, async () => {
    const h = harness({ encrypted: true, tpmBound: false, keyStored: true, lost: { at: 1 } });
    await h.panel.runDiskAction(h.shell, h.container, null, action);
    await h.panel.runDiskAction(h.shell, h.container, null, action);
    assert.equal(h.approvals.length, 2, "asked twice for two actions");
    for (const a of h.approvals) {
      assert.deepEqual(a.scopes, ["disk.recovery-key"]);
      assert.equal(a.app.id, "org.appmage.Settings");
    }
    const sent = h.calls.filter((c) => c.method === method);
    assert.deepEqual(sent.map((c) => c.options?.elevationToken), ["fresh-1", "fresh-2"]);
  });
}

test("the key is shown on the reveal screen without Copy; a new key says the old one stops working", async () => {
  const h = harness();
  confirms.length = 0;
  await h.panel.runDiskAction(h.shell, h.container, null, "show");
  await h.panel.runDiskAction(h.shell, h.container, null, "new");
  assert.equal(h.reveals.length, 2);
  for (const r of h.reveals) {
    assert.equal(r.copy, false);
    assert.equal(r.key, KEY);
    assert.equal(r.title, "This computer's recovery key");
  }
  assert.equal(h.reveals[0].confirm, false, "showing the working key needs no 'I've stored it'");
  assert.equal(h.reveals[1].confirm, true);
  assert.match(h.reveals[1].warning, /old recovery key stops working/);
  assert.equal(confirms.length, 1, "making a new key is confirmed first");
});

test("the key never sits in the panel or its markup", async () => {
  const h = harness();
  await h.panel.runDiskAction(h.shell, h.container, null, "show");
  assert.equal(JSON.stringify(Object.entries(h.panel).filter(([k]) => k !== "openReveal")).includes(KEY), false);
  assert.equal(h.panel.renderDiskProtection(h.shell).includes(KEY), false);
});

const read = (rel) => fs.readFileSync(new URL(rel, import.meta.url), "utf8");

test("Settings › Users and My Account have no per-home encryption, recovery key or Grow home", () => {
  const users = read("../src/client/components/panels/UsersPanel.js");
  for (const gone of ["encryptHome", "homeSizeGiB", "getHomeSpace", "homeEncrypted", "hasRecoveryKey", "RecoveryKeyRpc"]) {
    assert.equal(users.includes(gone), false, `UsersPanel: ${gone}`);
  }
  const mine = read("../src/client/components/panels/MyAccountPanel.js");
  for (const gone of ["MyRecoveryKeyCard", "growMyHome", "getHomeSpace", "hasRecoveryKey", "RecoveryKeyRpc", "Grow home", "recoveryKey"]) {
    assert.equal(mine.includes(gone), false, `MyAccountPanel: ${gone}`);
  }
  assert.equal(fs.existsSync(new URL("../src/client/components/panels/MyRecoveryKeyCard.js", import.meta.url)), false);
  const security = read("../src/client/components/panels/SecurityPanel.js");
  assert.equal(/ensureElevated\(\)[^;]*disk/.test(security), false);
  assert.equal(security.includes("homeEncrypted"), false);
});
