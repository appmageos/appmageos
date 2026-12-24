// Showcase B6 "Built to last" (2026-12-09), revised for disk-encryption-and-home-storage.md
// (2026-12-17): encryption is this computer's, not each home's. Login records say who may reset
// their password with this computer's recovery key (administrators on an encrypted computer, Q5),
// a new account reaches Root1 as a subvolume home with no size, the Assistant is pointed at the
// computer's encryption status, and a development-image update preview never offers a restart.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import OSConfigurationService from "../src/server/services/OSConfigurationService.js";
import HomedUserService from "../src/server/services/HomedUserService.js";
import OSUpdateService from "../src/server/services/OSUpdateService.js";
import { AgentCatalogue } from "../src/server/ai/catalogue/AgentCatalogue.js";

function loginRecords(encrypted) {
  const service = Object.create(OSConfigurationService.prototype);
  service.appServer = { getService: async () => ({
    diskProtection: async () => ({ encrypted }),
    list: async () => [
      { username: "alex", uid: 1000, realName: "Alex", storage: "subvolume", state: "active", isAdmin: true },
      { username: "meera", uid: 60001, realName: "Meera", storage: "subvolume", state: "inactive", isAdmin: false },
    ],
  }) };
  return service.getLoginUserRecords().then((records) => Object.fromEntries(records.map((r) => [r.username, r])));
}

test("login records offer the recovery-key reset to administrators on an encrypted computer only", async () => {
  const on = await loginRecords(true);
  assert.equal(on.alex.canResetWithRecoveryKey, true);
  assert.equal(on.meera.canResetWithRecoveryKey, false, "not an administrator");
  assert.equal(on.meera.homeStorage, "subvolume");
  for (const gone of ["homeEncrypted", "hasRecoveryKey", "homeSizeBytes", "homeFreeBytes"]) assert.equal(gone in on.meera, false, gone);
  const off = await loginRecords(false);
  assert.equal(off.alex.canResetWithRecoveryKey, false, "a computer that isn't encrypted has no recovery key");
});

test("a new account reaches Root1 as a subvolume home with no size or encryption choice", async () => {
  const service = Object.create(HomedUserService.prototype);
  const runs = [];
  service.appServer = { getService: async () => ({ run: async (args) => { runs.push(args); return {}; } }) };
  await service.create("meera", { password: "x", storage: "subvolume" });
  assert.deepEqual(runs[0].slice(0, 3), ["user-manage", "create", "meera"]);
  assert.deepEqual(JSON.parse(runs[0][3]), { password: "x", storage: "subvolume" });
  const rpc = fs.readFileSync(path.resolve(import.meta.dirname, "../src/server/rpc/SystemRpc.js"), "utf8");
  assert.match(rpc, /create\(username, \{ password, realName, shell, isAdmin, storage: "subvolume" \}\)/);
  for (const gone of ["encryptHome", "homeSizeGiB", "storage: \"luks\""]) assert.equal(rpc.includes(gone), false, gone);
});

test("the Assistant is pointed at the computer's encryption when asked whether files are encrypted", async () => {
  const catalogue = await new AgentCatalogue().load();
  for (const said of ["Is my home folder encrypted?", "Is this computer encrypted?"]) {
    const hints = catalogue.suggest(said, { limit: 4 }).map((h) => h.id);
    // `os disk status` is DiskProtectionRpc.getStatus (ai/commands/cli/disk.js); either entry is right.
    assert.ok(hints.includes("cmd:disk status") || hints.includes("rpc:DiskProtectionRpc.getStatus"), `${said}: ${hints}`);
  }
});

test("a verified preview is announced without a restart action", async () => {
  const service = Object.create(OSUpdateService.prototype);
  const sent = [];
  service.appServer = { getService: async () => ({ addNotification: async (n) => sent.push(n) }) };
  service.log = { warn() {} };
  await service._notify("ready", { state: "READY_TO_RESTART", preview: true, targetVersion: "0.2.1" });
  assert.match(sent[0].title, /0\.2\.1 is ready \(preview\)/);
  assert.equal(sent[0].actions.some((a) => a.rpc === "UpdateRpc.applyNow"), false);
  await service._notify("ready", { state: "READY_TO_RESTART", targetVersion: "0.2.1" });
  assert.deepEqual(sent[1].actions.map((a) => a.rpc), ["UpdateRpc.openSettings", undefined], "restarting is asked in Settings");
});

// The b6 rehearsal on a test laptop (2026-12-09): "Any updates for my computer?" was shown only app
// updates (AppCenterRpc.listUpdates, AppStoreRpc.updates), and the Assistant said the computer was
// up to date while AppMageOS 0.2.1 was available. The system update's own entries now say it.
test("asking about the computer's updates finds the system update, apps still find app updates", async () => {
  const catalogue = await new AgentCatalogue().load();
  const first = (text) => catalogue.suggest(text, { limit: 3 })[0]?.id;
  assert.equal(first("Any updates for my computer?"), "rpc:UpdateRpc.checkNow");
  assert.equal(first("is there a system update"), "rpc:UpdateRpc.checkNow");
  assert.equal(first("Yes, download it and get it ready."), "rpc:UpdateRpc.startUpdate");
  assert.equal(first("any app updates"), "rpc:AppCenterRpc.listUpdates");
});
