// The address a mail goes out from (Mail usage.md W16), with accounts as the real account service keeps them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { mailHome } from "./helpers/mail-service.js";
import { fakeSmtp } from "./helpers/fake-smtp.js";
import UserAccountService from "../src/server/services/UserAccountService.js";
import { accountAddress } from "../src/server/accounts/accountAddress.js";

test("a mail goes out from the account's address, whatever the account is called", async (t) => {
  const home = await mailHome(), smtp = await fakeSmtp(), config = await mkdtemp(path.join(os.tmpdir(), "mail-own-")), before = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = config;
  const accounts = new UserAccountService({ isTestEnvironment: true, io: { emit() {} }, getService: async () => null });
  t.after(async () => {
    await accounts.destroy?.(); await home.close(); await smtp.close(); await rm(config, { recursive: true, force: true });
    if (before === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = before;
  });
  home.useSmtp(smtp);
  const mail = await home.start();
  mail.userAccountService = accounts;
  const account = await accounts.addAccount({ providerId: "smtp-test", label: "My mail", username: "me@example.test", credentials: { ...home.creds, imapHost: "localhost" } });
  assert.equal((await mail.sendMail({ accountId: account.id, to: ["ana@example.test"], subject: "Plan", bodyText: "Hi" })).success, true);
  assert.match(String(smtp.taken[0].raw), /^From: <?me@example\.test>?\r$/mu);
  assert.deepEqual((await home.sent(mail)).map((m) => m.from.address), ["me@example.test"]);
  assert.equal((await mail.getInboxes()).accounts[0].email, "me@example.test");
  // The Assistant and os-cfg may name the account by its address.
  assert.equal((await mail.sendMail({ accountId: "ME@example.test", to: ["ana@example.test"], subject: "Second", bodyText: "Hi" })).success, true);
  const draft = await mail.saveDraft({ accountId: account.id, subject: "Later" });
  assert.equal((await mail.getMessage(draft.id)).from.address, "me@example.test");
});

test("a name is never taken for an address", () => {
  assert.equal(accountAddress({ username: "me", config: { email: "me@example.test" }, label: "Work" }), "me@example.test");
  assert.equal(accountAddress({ label: "me@example.test" }), "me@example.test");
  for (const account of [null, {}, { username: "me", label: "Me @ work" }]) assert.equal(accountAddress(account), "");
});
