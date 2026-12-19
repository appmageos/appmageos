// Settings: machine-level controls (AppMage account join/leave/remote access, update preferences)
// sit behind the Settings lock, like every other administrator setting: no
// per-click password prompt; the usual unlock grants account.machine; ProAccount (joining key,
// detach) is an adminOnly panel that sends the unlock's approval.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { accountStateText, leaveAccount, machineAccountRpc, machineLock, machineLockHtml, personalOnlyNote, unlockSettings } from "../src/client/components/panels/helpers/machineAccountAdmin.js";

function shell(token = null) {
  const calls = []; const prompts = [];
  return {
    calls, prompts, elevationToken: token, t: (s, r) => String(s).replace(/\{(\w+)\}/g, (_, k) => r?.[k] ?? `{${k}}`),
    async rpc(method, params, opts = {}) { calls.push([method, params, opts.elevationToken || null]); return { ok: true }; },
    async requestElevationForApp(app, scopes) { prompts.push(scopes); return "PROMPTED"; },
    async toggleAdmin() { prompts.push("unlock"); this.elevationToken = "UNLOCKED"; },
  };
}

test("locked: nothing is sent and no password is asked for", async () => {
  const s = shell(null);
  const out = await machineAccountRpc(s, "releaseMachine", {});
  assert.equal(out.locked, true);
  assert.deepEqual(s.calls, []);
  assert.deepEqual(s.prompts, []);
});

test("unlocked: the call carries the unlock's approval, no prompt", async () => {
  const s = shell("UNLOCKED");
  await machineAccountRpc(s, "setRemoteLogin", { id: "joined", enabled: false });
  await machineAccountRpc(s, "SupernetRpc.attachWithKey", { joiningKey: "k" });
  assert.deepEqual(s.calls.map((c) => [c[0], c[2]]), [["AppMageAccountRpc.setRemoteLogin", "UNLOCKED"], ["SupernetRpc.attachWithKey", "UNLOCKED"]]);
  assert.deepEqual(s.prompts, []);
});

test("the lock says who can unlock; Unlock is the usual Settings unlock", async () => {
  const admin = machineLock(shell(null), { machineAdmin: { administrator: true } });
  assert.deepEqual(admin, { locked: true, canUnlock: true, text: "Unlock Settings to change this." });
  const other = machineLock(shell(null), { machineAdmin: { administrator: false } });
  assert.equal(other.text, "An administrator must unlock Settings to change this.");
  assert.equal(other.canUnlock, false);
  assert.doesNotMatch(machineLockHtml(shell(null), other), /unlock-settings/);
  assert.match(machineLockHtml(shell(null), admin), /bi-lock-fill[^]*data-act="unlock-settings"/);
  assert.equal(machineLock(shell("UNLOCKED"), {}).locked, false);
  assert.equal(machineLockHtml(shell("UNLOCKED"), machineLock(shell("UNLOCKED"), {})), "");
  const s = shell(null);
  assert.equal(await unlockSettings(s), "UNLOCKED");
  assert.deepEqual(s.prompts, ["unlock"]);
});

test("unlocking Settings grants account.machine with the other administrator scopes", () => {
  const source = fs.readFileSync(new URL("../src/client/components/OsSettingsShell.js", import.meta.url), "utf8");
  const ensure = source.slice(source.indexOf("async ensureElevated()"), source.indexOf("async ensureElevated()") + 800);
  assert.match(ensure, /"settings\.system"[^]*"account\.machine"/);
});

test("the private network section has no joining-key entry (design decision D6) and its actions go with the unlock (S7)", () => {
  const source = fs.readFileSync(new URL("../src/client/components/panels/NetworkCard.js", import.meta.url), "utf8");
  // Joining keys are an admin's tool for servers, cloud VMs and bulk setup, used through os-cfg or
  // cloud-init; a person with a computer signs in instead (machine-groups-and-sync.md D6).
  assert.doesNotMatch(source, /attachWithKey|pa-key|Joining Key/);
  assert.match(source, /machineAccountRpc\(this\.shell, "MeshRpc\.setEnabled"/);
  assert.doesNotMatch(source, /SupernetRpc\.detach/, "leaving is the AppMage Account card's Leave");
  assert.doesNotMatch(source, /requestElevationForApp/, "no per-click prompt");
});

test("locked: a machine action comes back as a failure to show, never as a silent cancel", async () => {
  const out = await machineAccountRpc(shell(null), "releaseMachine", {});
  assert.equal(out.ok, false);
  assert.equal(out.cancelled, undefined, "the card treats cancelled as nothing to report");
  assert.match(out.error, /Unlock Settings/);
});

test("leaveAccount: confirm, the unlock's approval, and words for every outcome", async () => {
  const dialogs = [];
  const make = (answer, reply) => {
    const s = shell("UNLOCKED");
    s.destructiveDialog = async (message) => { dialogs.push(message); return answer; };
    s.rpc = async (method, params, opts = {}) => { s.calls.push([method, params, opts.elevationToken || null]); return reply; };
    return s;
  };
  const no = make(false, { ok: true });
  assert.deepEqual(await leaveAccount(no), { ok: false, cancelled: true });
  assert.deepEqual(no.calls, []);
  const yes = make(true, { ok: true, released: true, portalNotified: true, problems: [] });
  const done = await leaveAccount(yes);
  assert.deepEqual(yes.calls, [["AppMageAccountRpc.releaseMachine", {}, "UNLOCKED"]]);
  assert.match(done.text, /its seat is free/);
  const later = await leaveAccount(make(true, { ok: true, released: true, portalNotified: false, portalPending: true, problems: [] }));
  assert.match(later.text, /which it does by itself/);
  const refused = await leaveAccount(make(true, { ok: false, code: "ADMIN_REQUIRED", error: "Needs an administrator of this computer." }));
  assert.deepEqual([refused.ok, refused.error], [false, "Needs an administrator of this computer."]);
  assert.equal(dialogs.length, 4);
});

test("the state sentence for joined and signed out names the account", () => {
  assert.equal(accountStateText(shell(), { state: "joined-signed-out", account: "Omnix" }), "This computer is joined to {account}; you're signed out.".replace("{account}", "Omnix"));
});

test("personal-only note", () => {
  assert.match(personalOnlyNote(shell(), { joinSkipped: "needs-administrator" }), /personal use only/);
  assert.equal(personalOnlyNote(shell(), { ok: true }), "");
});
