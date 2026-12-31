// Showcase B6 "Built to last" (2026-12-09), revised for disk-encryption-and-home-storage.md
// (2026-12-17): encryption is this computer's, not each home's. Settings › Security shows the
// computer's encryption, Settings › Users has no encrypt-home choice and offers an administrator's
// home folder limit, and a development image shows the update preview (checked, downloaded,
// verified, never installed) instead of "live mode".
import test from "node:test";
import assert from "node:assert/strict";
import { ownGlobals } from "./helpers/own-globals.js";

ownGlobals({ window: {} });
const { default: UpdatesPanel } = await import("../src/client/components/panels/UpdatesPanel.js");
const { default: UsersPanel } = await import("../src/client/components/panels/UsersPanel.js");
const { default: SecurityPanel } = await import("../src/client/components/panels/SecurityPanel.js");

const t = (s, r) => (r ? String(s).replace(/\{(\w+)\}/g, (_m, k) => r[k]) : s);

async function updates(status, prefs = {}) {
  const shell = {
    elevationToken: null, t, escapeHtml: (s) => String(s), log: { warn() {} },
    async rpc(m) {
      if (m === "OSElevationRpc.getStatus") return { canAttemptElevation: true };
      if (m === "UpdateRpc.getStatus") return status;
      if (m === "UpdateRpc.getPreferences") return { preferences: prefs };
      if (m === "UpdateRpc.getHistory") return { history: [] };
      return {};
    },
  };
  const container = { innerHTML: "", querySelectorAll: () => [] };
  const p = new UpdatesPanel();
  await p.render(shell, container); p.destroy();
  return container.innerHTML;
}

test("a development image offers the preview switch, not 'live mode'", async () => {
  const html = await updates({ state: "IDLE", mode: "development", runningVersion: "0.2.0", previewAvailable: true, previewEnabled: false });
  assert.match(html, /updates-dev-image/);
  assert.match(html, /data-pref="preview"/);
  assert.doesNotMatch(html, /live mode/);
  assert.doesNotMatch(html, /data-act="check"/); // nothing to check until the preview is on
});

test("a verified preview reads 'ready to install' and offers no restart", async () => {
  const html = await updates({ state: "READY_TO_RESTART", preview: true, targetVersion: "0.2.1", mode: "development", previewEnabled: true },
    { devImagePreview: true });
  assert.match(html, /Ready to install — restart to apply/);
  assert.match(html, /AppMageOS 0\.2\.1 is downloaded and verified\. Preview on a development image/);
  assert.doesNotMatch(html, /data-act="apply"/);
  assert.match(html, /data-pref="preview" checked/);
});

test("an installed release still offers Restart now", async () => {
  const html = await updates({ state: "READY_TO_RESTART", targetVersion: "0.2.1", mode: "installed" });
  assert.match(html, /data-act="apply"/);
  assert.doesNotMatch(html, /updates-dev-image/);
});

function usersShell(records, { details = [], disk = { encrypted: true, homeLimitsMode: "squota" } } = {}) {
  const calls = [];
  return { calls, shell: {
    t, escapeHtml: (s) => String(s), log: { warn() {} },
    ensureElevated: async () => {},
    async rpc(m, p) {
      calls.push([m, p]);
      if (m === "OSConfigurationRpc.getLoginUserRecords") return records;
      if (m === "SystemRpc.listUsersWithDetails") return details;
      if (m === "DiskProtectionRpc.getStatus") return disk;
      return {};
    },
  } };
}

test("Settings › Users has no per-home encryption: no badge, no encrypt choice, no size", async () => {
  const { shell, calls } = usersShell([
    { username: "alex", realName: "Alex", homeStorage: "subvolume", isAdmin: true },
    { username: "meera", realName: "Meera", homeStorage: "subvolume" },
  ]);
  const container = { innerHTML: "" };
  await new UsersPanel().render(shell, container);
  assert.doesNotMatch(container.innerHTML, /new-encrypt-home|new-home-size|Encrypted home|Home not encrypted|No recovery key/);
  assert.equal(calls.some(([m]) => m === "SystemRpc.getHomeSpace"), false);
});

test("Settings › Users shows each subvolume home's limit: off by default, or the limit and its use", async () => {
  const GIB = 1024 ** 3;
  const { shell } = usersShell(
    [{ username: "alex", realName: "Alex", homeStorage: "subvolume", isAdmin: true },
     { username: "meera", realName: "Meera", homeStorage: "subvolume" },
     { username: "old", realName: "Old", homeStorage: "directory" }],
    { details: [{ username: "alex", storage: "subvolume" }, { username: "meera", storage: "subvolume", homeLimit: 20 * GIB, diskUsage: 5 * GIB },
      { username: "old", storage: "directory" }] });
  const container = { innerHTML: "" };
  await new UsersPanel().render(shell, container);
  const card = (name) => container.innerHTML.split('class="user-account-card"').find((c) => c.includes(`data-username="${name}"`));
  assert.match(card("alex"), /Off — Alex can use any free space on this computer\./);
  assert.match(card("meera"), /data-limit="20"[^]*Limit to 20 GB · Using 5 of 20 GB/);
  assert.match(card("meera"), /btn-home-limit-off/);
  assert.doesNotMatch(card("old"), /user-home-limit/, "only subvolume homes can have a limit");
});

test("home folder limits are refused, not offered, when the drive uses full quotas", async () => {
  const { shell } = usersShell([{ username: "meera", realName: "Meera", homeStorage: "subvolume" }],
    { details: [{ username: "meera", storage: "subvolume" }], disk: { encrypted: true, homeLimitsMode: "qgroup" } });
  const container = { innerHTML: "" };
  await new UsersPanel().render(shell, container);
  assert.match(container.innerHTML, /Home folder limits aren't available on this computer\./);
  assert.match(container.innerHTML, /btn-home-limit-set" type="button" data-user="meera" disabled/);
});

test("creating an account sends no encryption or size choice", async () => {
  const { shell, calls } = usersShell([]);
  const values = { "#new-username": "meera", "#new-password": "x", "#new-realname": "Meera", "#new-shell": "/bin/bash" };
  const checks = { "#new-is-admin": false };
  const nodes = {};
  const node = (sel) => (nodes[sel] ||= { value: values[sel], checked: checks[sel], style: {}, classList: { add() {}, remove() {} }, textContent: "" });
  const container = { innerHTML: "", querySelector: node, querySelectorAll: () => [] };
  const panel = new UsersPanel();
  panel.render = async () => {}; panel.bindEvents = UsersPanel.prototype.bindEvents;
  await UsersPanel.prototype.bindEvents.call(panel, shell, container);
  await nodes["#btn-submit-add-user"].onclick();
  const create = calls.find(([m]) => m === "SystemRpc.createUser");
  assert.deepEqual(create[1], { username: "meera", password: "x", realName: "Meera", shell: "/bin/bash", isAdmin: false });
});

function securityCard(disk, administrator = true) {
  const panel = new SecurityPanel();
  panel.disk = disk;
  panel.administrator = administrator;
  return panel.renderDiskProtection({ t, escapeHtml: (s) => String(s) });
}

test("Settings › Security shows this computer's encryption, not each home's", () => {
  const on = securityCard({ encrypted: true, tpmBound: true, keyStored: true });
  assert.match(on, /This computer's encryption/);
  assert.match(on, /It unlocks automatically when it starts\./);
  assert.match(on, /id="btn-disk-show-key"[^]*id="btn-disk-new-key"/);
  assert.doesNotMatch(on, /btn-disk-reseal|LUKS|data-username/);
  assert.match(securityCard({ encrypted: false, reason: "no-tpm" }), /not encrypted \(this computer has no security chip\)/);
  assert.match(securityCard({ encrypted: false, reason: "turned-off" }), /not encrypted \(encryption was turned off when it was installed\)/);
  assert.doesNotMatch(securityCard({ encrypted: false, reason: "no-tpm" }), /btn-disk-/);
});

test("after a lost report or a failed re-seal, an administrator can turn automatic unlock back on", () => {
  const lost = securityCard({ encrypted: true, tpmBound: false, keyStored: true, lost: { at: 1 } });
  assert.match(lost, /Automatic unlock is off because this computer was reported lost/);
  assert.match(lost, /id="btn-disk-reseal"[^]*Turn automatic unlock back on/);
  // The chip didn't answer in this start: nothing was changed, so nothing is to be set up again.
  const silent = securityCard({ encrypted: true, tpmBound: true, keyStored: true, resealNotice: "chip" });
  assert.match(silent, /sec-disk-chip-silent/);
  assert.doesNotMatch(silent, /btn-disk-reseal|sec-disk-reseal-failed/);
  const failed = securityCard({ encrypted: true, tpmBound: false, keyStored: true, resealNotice: "failed" });
  assert.match(failed, /the recovery key will be needed at the next startup/);
  assert.match(failed, /id="btn-disk-reseal"[^]*Retry/);
  assert.match(securityCard({ encrypted: true, tpmBound: true, keyStored: true, resealNotice: "done", lastRecoveryBootAt: 1700000000 }),
    /asked for its recovery key at startup on .*Automatic unlock has been set up again\./);
});

test("someone who isn't an administrator sees only the status", () => {
  const html = securityCard({ encrypted: true, tpmBound: true, keyStored: true }, false);
  assert.match(html, /Only administrators can see the recovery key\./);
  assert.doesNotMatch(html, /btn-disk-/);
});
