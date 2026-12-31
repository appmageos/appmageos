// This computer's recovery key (disk-encryption-and-home-storage.md §5.8, §7, D3): one key per
// computer, shown and replaced only by an administrator in Settings › Security, with a fresh
// approval each time; never seen by the Assistant, never in argv or a log. The Root1 side is in
// tests/root1/test_disk_protection.py. The old per-home key model is gone (§10).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as vault from "../src/server/helpers/recovery-key-vault.js";
import { elevationNeeds } from "../src/server/helpers/elevation-needs.js";
import { personsYes, withPersonsYes } from "../src/server/helpers/persons-yes.js";
import { runAsAgent } from "../src/server/helpers/agent-actor.js";
import { Logger } from "../../user-session-server/src/runtime-kit/Logger.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "../../../../..");
const read = (rel) => fs.readFileSync(path.join(REPO, rel), "utf8");
const KEY_SHAPE = /^[cbdefghijklnrtuv]{8}(-[cbdefghijklnrtuv]{8}){7}$/;

async function diskRpc({ verify = true, rootResult, rootError } = {}) {
  const { default: DiskProtectionRpc } = await import("../src/server/rpc/DiskProtectionRpc.js.transpiled.mjs");
  const calls = { root: [], arm: [], status: 0 };
  const services = {
    OSElevationService: {
      async armOneTimeGrant(token, need) { calls.arm.push([token, need]); return verify; },
    },
    Root1ClientService: {
      async run(args, opts) { calls.root.push([args, opts]); if (rootError) throw rootError; return rootResult; },
    },
    HomedUserService: { async diskProtection() { calls.status += 1; return { encrypted: true, tpmBound: true, keyStored: true }; } },
  };
  const rpc = Object.create(DiskProtectionRpc.prototype);
  rpc.appServer = { getService: async (name) => services[name] };
  rpc.log = { info() {}, warn() {}, error() {}, debug() {} };
  return { rpc, calls };
}

test("the vault hands a deposited key out once, by revealId only", () => {
  const key = vault.makeRecoveryKey();
  assert.match(key, KEY_SHAPE);
  const id = vault.deposit(key, { purpose: "machine", kind: "show" });
  assert.doesNotMatch(id, /[cbdefghijklnrtuv]{8}-/);
  assert.deepEqual(vault.take(id), { key, meta: { purpose: "machine", kind: "show" } });
  assert.equal(vault.take(id), null, "a second read gets nothing");
});

test("a prepared backup passphrase is consumed once, for its own purpose only, and never taken", () => {
  const { revealId, key } = vault.prepare({ purpose: "backup" });
  assert.match(key, KEY_SHAPE);
  assert.equal(vault.take(revealId), null, "the reveal path cannot read a prepared key");
  assert.equal(vault.consume(revealId, "other"), null, "another purpose cannot use it");
  assert.equal(vault.consume(revealId, "backup"), key);
  assert.equal(vault.consume(revealId, "backup"), null);
  const other = vault.prepare({ purpose: "backup" });
  vault.discard(other.revealId);
  assert.equal(vault.consume(other.revealId, "backup"), null, "a cancelled reveal leaves nothing");
});

test("vault entries expire", () => {
  const now = Date.now();
  const id = vault.deposit(vault.makeRecoveryKey(), {}, { now });
  assert.equal(vault.take(id, { now: now + vault.TTL_MS + 1 }), null);
});

test("typed keys are normalized: upper case, no dashes and spaces all work; junk does not", () => {
  const key = vault.makeRecoveryKey();
  assert.equal(vault.normalizeRecoveryKey(key.toUpperCase()), key);
  assert.equal(vault.normalizeRecoveryKey(key.replaceAll("-", "")), key);
  assert.equal(vault.normalizeRecoveryKey(` ${key.replaceAll("-", " ")} `), key);
  assert.equal(vault.normalizeRecoveryKey("not-a-key"), null);
  assert.equal(vault.normalizeRecoveryKey(key.replace(/^./, "a")), null, "a is not a modhex letter");
});

test("showing this computer's key returns a revealId, never the key, and spends the approval", async () => {
  const key = vault.makeRecoveryKey();
  const { rpc, calls } = await diskRpc({ rootResult: { recoveryKey: key } });
  const result = await rpc.showRecoveryKey({}, { elevationToken: "tok" });
  assert.equal(JSON.stringify(result).includes(key), false);
  assert.deepEqual(calls.root.map(([args]) => args), [["disk-recovery-key-show"]], "a fixed verb; the key never in argv");
  assert.deepEqual(calls.arm, [["tok", { appId: "org.appmage.Settings", scope: "disk.recovery-key" }]],
    "the approval becomes one grant for this action: the next one asks again");
  assert.equal(vault.take(result.revealId).key, key);
});

test("making a new key reveals the new one and says it must be saved", async () => {
  const key = vault.makeRecoveryKey();
  const { rpc, calls } = await diskRpc({ rootResult: { recoveryKey: key } });
  const result = await rpc.makeNewRecoveryKey({}, { elevationToken: "tok" });
  assert.equal(result.mustBeSaved, true);
  assert.deepEqual(calls.root.map(([args]) => args), [["disk-recovery-key-rotate"]]);
  assert.equal(vault.take(result.revealId).key, key);
});

test("the key actions need a fresh disk.recovery-key approval and refuse the Assistant", async () => {
  const { rpc, calls } = await diskRpc({ verify: false, rootResult: { recoveryKey: vault.makeRecoveryKey() } });
  await assert.rejects(rpc.showRecoveryKey({}, { elevationToken: "stale" }), { code: "ELEVATION_REQUIRED" });
  const human = await diskRpc({ rootResult: { recoveryKey: vault.makeRecoveryKey() } });
  for (const method of ["showRecoveryKey", "makeNewRecoveryKey", "turnAutomaticUnlockBackOn"]) {
    await assert.rejects(runAsAgent(() => human.rpc[method]({}, { elevationToken: "tok" })), { code: "HUMAN_ONLY" }, method);
    await assert.rejects(human.rpc[method]({}, { elevationToken: "tok", actor: "automation" }), { code: "HUMAN_ONLY" }, method);
  }
  assert.equal(calls.root.length + human.calls.root.length, 0, "Root1 never reached");
});

test("the re-seal runs for the Assistant with the person's yes and then their password; the key itself never does", async () => {
  const { rpc, calls } = await diskRpc({ verify: false }), id = "DiskProtectionRpc.turnAutomaticUnlockBackOn", capture = { missing: null };
  const withYes = (run) => withPersonsYes({ method: id, params: {} }, () => { personsYes(id, {}).use(); return runAsAgent(run); });
  await assert.rejects(withYes(() => elevationNeeds.run(capture, () => rpc.turnAutomaticUnlockBackOn({}, {}))), { code: "ELEVATION_REQUIRED" });
  assert.deepEqual(capture.missing, { appId: "org.appmage.Settings", scopes: ["disk.recovery-key"] }, "the password is asked for exactly this");
  assert.equal(calls.root.length, 0);
  const approved = await diskRpc({ rootResult: { ok: true } });
  await withYes(() => approved.rpc.turnAutomaticUnlockBackOn({}, { elevationToken: "tok" }));
  assert.equal(approved.calls.root.length, 1);
  await assert.rejects(withYes(() => approved.rpc.showRecoveryKey({}, { elevationToken: "tok" })), { code: "HUMAN_ONLY" });
});

test("Root1's errors become plain words, never Root1's text", async () => {
  const { rpc } = await diskRpc({ rootError: Object.assign(new Error("Drive protection operation failed: /dev/sda3"), { type: "org.appmage.Root1.Error.NotEncrypted" }) });
  await assert.rejects(rpc.showRecoveryKey({}, { elevationToken: "tok" }), (error) => {
    assert.equal(error.code, "NotEncrypted");
    assert.doesNotMatch(error.message, /dev|Root1/);
    return true;
  });
});

test("an answer without a key is said as a missing key", async () => {
  const { rpc } = await diskRpc({ rootError: null, rootResult: {} });
  await assert.rejects(rpc.showRecoveryKey({}, { elevationToken: "tok" }), { code: "RecoveryKeyMissing" });
});

test("a new key that failed after it could have changed is not called a failure", async () => {
  const code = async (method, answer) => (await diskRpc(answer)).rpc[method]({}, { elevationToken: "tok" }).then(() => "worked", (error) => error.code);
  const root = (reason) => ({ rootError: Object.assign(new Error("root's words"), reason ? { type: `org.appmage.Root1.Error.${reason}` } : {}) });
  for (const reason of ["OperationFailed", "NoReply", "ResealFailed", ""]) {
    assert.equal(await code("makeNewRecoveryKey", root(reason)), "RecoveryKeyMayHaveChanged", reason || "no reason");
    assert.notEqual(await code("showRecoveryKey", root(reason)), "RecoveryKeyMayHaveChanged", reason || "no reason");
  }
  assert.equal(await code("makeNewRecoveryKey", { rootResult: {} }), "RecoveryKeyMayHaveChanged");
  assert.equal(await code("showRecoveryKey", { rootResult: {} }), "RecoveryKeyMissing");
  for (const reason of ["NotEncrypted", "Busy", "RateLimited", "NotAuthorized", "RecoveryKeyMissing"])
    for (const method of ["makeNewRecoveryKey", "showRecoveryKey"]) assert.equal(await code(method, root(reason)), reason, method);
  assert.equal(await code("makeNewRecoveryKey", { verify: false }), "ELEVATION_REQUIRED");
});

test("the status is for everyone, the Assistant included, and has no key in it", async () => {
  const { rpc, calls } = await diskRpc();
  assert.deepEqual(await runAsAgent(() => rpc.getStatus()), { encrypted: true, tpmBound: true, keyStored: true });
  assert.equal(calls.status, 1);
  const source = read("subsystems/web-runtime/apps/system-ui-server/src/server/rpc/DiskProtectionRpc.js");
  const decorator = source.slice(source.lastIndexOf("@rpcMethod(", source.indexOf("async getStatus(")), source.indexOf("async getStatus("));
  assert.doesNotMatch(decorator, /agent: false/);
});

test("every recovery-key RPC is hidden from the Assistant and sensitive", () => {
  const sources = {
    "RecoveryKeyRpc.js": ["take", "prepare", "discard"],
    "DiskProtectionRpc.js": ["showRecoveryKey", "makeNewRecoveryKey"],
    "SystemRpc.js": ["resetPasswordWithRecoveryKey", "changeMyPassword"],
    "StorageRpc.js": ["addBackupRecoveryKey", "attachBackup"],
  };
  for (const [file, methods] of Object.entries(sources)) {
    const source = read(`subsystems/web-runtime/apps/system-ui-server/src/server/rpc/${file}`);
    for (const method of methods) {
      const at = source.search(new RegExp(`\\n  async ${method}\\(`));
      assert.ok(at > 0, `${file} ${method}`);
      const decorator = source.slice(source.lastIndexOf("@rpcMethod(", at), at);
      assert.match(decorator, /agent: false/, `${file} ${method} is agent: false`);
      if (!["discard", "addBackupRecoveryKey"].includes(method)) assert.match(decorator, /sensitive: true/, `${file} ${method} is sensitive`);
    }
  }
  const recovery = read("subsystems/web-runtime/apps/system-ui-server/src/server/rpc/RecoveryKeyRpc.js");
  assert.match(recovery, /z\.enum\(\["backup"\]\)/, "prepare is for backup passphrases only");
});

test("the recovery-key commands exist on neither os-cfg nor the Assistant's os tool", async () => {
  const { DISK_CLI } = await import("../src/server/ai/commands/cli/disk.js");
  assert.deepEqual(Object.keys(DISK_CLI.commands), ["status", "removable", "open", "eject"]);
  assert.equal(DISK_CLI.commands.status.surface, undefined, "status is on both sides");
  assert.match(read("subsystems/web-runtime/apps/system-ui-server/src/server/ai/commands/cli/disk.js"), /machine secret, human-only \(D3\)/);
});

test("a recovery key never reaches a log line, in the message or in fields", () => {
  const key = vault.makeRecoveryKey();
  const lines = [];
  const out = process.stdout.write;
  const err = process.stderr.write;
  process.stdout.write = (chunk) => { lines.push(String(chunk)); return true; };
  process.stderr.write = (chunk) => { lines.push(String(chunk)); return true; };
  try {
    const log = Logger.getLogger("test", "disk");
    log.info(`shown ${key}`);
    log.warn("result", { result: { note: key }, recoveryKey: key });
    log.error(new Error(`cryptsetup said ${key.toUpperCase()}`));
  } finally {
    process.stdout.write = out;
    process.stderr.write = err;
  }
  assert.ok(lines.length >= 3);
  for (const line of lines) assert.equal(line.toLowerCase().includes(key), false, line);
});

test("the key stays out of page state, plan files and argv", () => {
  const reveal = read("subsystems/web-runtime/apps/system-ui-server/src/client/components/OsRecoveryKeyReveal.js");
  assert.match(reveal, /attachShadow\(\{ mode: "closed" \}\)/, "a closed shadow root: no document text, no UI Controller snapshot");
  assert.match(reveal, /data-human-only/, "the Assistant cannot press I've stored it");
  const oscfg = read("subsystems/web-runtime/apps/system-ui-server/src/bin/os-cfg.js");
  assert.match(oscfg, /'user create': positional\(\(username, options\)/, "no password argument");
  assert.doesNotMatch(oscfg.slice(oscfg.indexOf("'user create'"), oscfg.indexOf("'user delete'")), /recoveryKey|luks/);
});

test("forgot password on the login screen: administrators, this computer's key, Root1 over the bus", () => {
  const service = read("subsystems/web-runtime/apps/system-ui-server/src/server/services/HomedUserService.js");
  const reset = service.slice(service.indexOf("async resetWithRecoveryKey("), service.indexOf("async diskProtection("));
  assert.match(reset, /DiskRecoveryPasswordReset\(username, JSON\.stringify\(\{ recoveryKey, password \}\)\)/);
  assert.doesNotMatch(reset, /execFile|spawn|UserManage/);
  const config = read("subsystems/web-runtime/apps/system-ui-server/src/server/services/OSConfigurationService.js");
  assert.match(config, /canResetWithRecoveryKey: encrypted && Boolean\(user\.isAdmin\)/);
  const login = read("subsystems/web-runtime/apps/desktop-shell/src/client/components/login/OsLoginShell.js");
  assert.match(login, /SystemRpc\.resetPasswordWithRecoveryKey/);
  assert.match(login, /canResetWithRecoveryKey/, "only offered to an administrator on an encrypted computer");
});

test("a reset homed has not confirmed, or without an answer, is not called a failure", async () => {
  const { resetFailure } = await import("../src/server/services/HomedUserService.js");
  for (const type of ["org.appmage.Root1.Error.ChangeNotConfirmed", "org.freedesktop.DBus.Error.NoReply"]) {
    const failure = resetFailure({ type });
    assert.equal(failure.code, "CHANGE_NOT_CONFIRMED", type);
    assert.match(failure.message, /may already be set.*try to sign in with it first/);
  }
  assert.equal(resetFailure({ type: "org.appmage.Root1.Error.BadSecret" }).code, "BadSecret");
  assert.deepEqual([resetFailure({ message: "secret detail" }).code, resetFailure({}).message], ["OperationFailed", "The password could not be reset."]);
});

test("new accounts get a subvolume home with no size, and no key", () => {
  const rpc = read("subsystems/web-runtime/apps/system-ui-server/src/server/rpc/SystemRpc.js");
  const start = rpc.indexOf("async createUser(");
  const create = rpc.slice(start, rpc.indexOf("@rpcMethod(", start));
  assert.match(create, /storage: "subvolume"/);
  assert.doesNotMatch(create, /luks|diskSize|recoveryKey|encryptHome|homeSizeGiB/);
});
