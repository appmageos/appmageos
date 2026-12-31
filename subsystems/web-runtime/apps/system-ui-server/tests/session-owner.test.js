// Whose session it is (helpers/session-owner.js): work in the background has a user in a person's session and in the live one,
// whose account is a system account; the login screen, root and other system accounts have none.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ownerContext, sessionOwner } from "../src/server/helpers/session-owner.js";
import { uidRangeLines } from "../../../../../scripts/check-session-owner.mjs";
import UserAccountService from "../src/server/services/UserAccountService.js";
import { ServiceRegistry } from "../../user-session-server/src/session/ServiceRegistry.js";

const as = (uid, username) => () => ({ uid, gid: uid, username, homedir: `/home/${username}`, shell: "/bin/bash" });
const LIVE = as(947, "appmage");

test("a person and the live account own their session; the login screen, root and other system accounts don't", () => {
  for (const who of [as(1000, "ada"), as(60001, "bea"), LIVE]) assert.equal(sessionOwner(who).uid, who().uid);
  for (const who of [as(961, "greeter"), as(1000, "greeter"), as(0, "root"), as(0, "appmage"), as(948, "appmage-agent"), as(65534, "nobody"), () => { throw new Error("no such user"); }]) assert.equal(sessionOwner(who), null);
  assert.deepEqual(ownerContext(LIVE()).osUser.roles, ["os:user"], "no more rights than any person");
  assert.equal(ownerContext(null), null);
});

test("accounts are there for work in the background of the live session, and stay closed on the login screen", () => {
  const accounts = new UserAccountService({ getService: async () => null });
  accounts.identity = { getCurrentUser() { throw new Error("no request"); }, resolveUserByUid: (uid) => ({ uid, username: "appmage", home: "/home/appmage" }) };
  accounts._accounts.set("acc_1", { id: "acc_1", label: "Mine", providerId: "imap-smtp", scope: "user", ownerId: "user:appmage" });
  accounts._accounts.set("acc_2", { id: "acc_2", label: "Another's", providerId: "imap-smtp", scope: "user", ownerId: "user:ada", assignedUid: 1000 });
  accounts._sessionOwner = () => sessionOwner(LIVE);
  assert.deepEqual(accounts.listAccounts().map((a) => a.id), ["acc_1"]);
  accounts._sessionOwner = () => sessionOwner(as(961, "greeter"));
  const env = [process.env.NODE_ENV, process.env.APPMAGE_TEST_ENV]; delete process.env.NODE_ENV; delete process.env.APPMAGE_TEST_ENV;
  try { assert.deepEqual(accounts.listAccounts(), []); } finally { if (env[0] !== undefined) process.env.NODE_ENV = env[0]; if (env[1] !== undefined) process.env.APPMAGE_TEST_ENV = env[1]; }
});

test("services that work by themselves start in the live session, not on the login screen", async () => {
  for (const [who, starts] of [[LIVE, 1], [as(961, "greeter"), 0]]) {
    let started = 0;
    const registry = new ServiceRegistry({ owner: () => sessionOwner(who) });
    registry.registerService("Background", class { async initialize() { started += 1; } });
    await registry.initialize({ getContextManager: () => null });
    await registry.startDeferred();
    assert.equal(started, starts, who().username);
    await registry.destroy();
  }
});

test("the check finds a UID taken for an answer, and lets a reasoned range pass", () => {
  for (const line of ["if (uid >= 1000) start();", "if (!(info.uid >= 1000) || x) return;", "if (!(process.getuid?.() >= 1000)) return;", "this.off = this.uid < 1000;"]) assert.equal(uidRangeLines("a.js", line).length, 1, line);
  for (const text of ["// uid >= 1000", "// uid range: accounts of the installed system\nif (uid >= 1000) x();", "if (size >= 1000) x();"]) assert.equal(uidRangeLines("a.js", text).length, 0, text);
});
