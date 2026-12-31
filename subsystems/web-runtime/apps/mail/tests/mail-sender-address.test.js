// The composer never chooses another sender (docs/usage.md W16).
import test from "node:test";
import assert from "node:assert/strict";
import { draftServer, openScreen } from "./helpers/composer-screen.js";

globalThis.translationManager ??= { t: (key, values = {}) => key.replace(/\{(\w+)\}/gu, (whole, name) => values?.[name] ?? whole) };
const accounts = [{ accountId: "acc_1", accountLabel: "Me", email: "me@example.com" }, { accountId: "acc_2", accountLabel: "Work", email: "w@example.com" }];
const gone = [{ accountId: "acc_old", email: "old@example.com" }];
const draft = { draftId: "d1", revision: 1, accountId: "acc_old", to: [{ address: "bob@example.com" }], cc: [], bcc: [], subject: "S", bodyHtml: "<p>x</p>", attachments: [] };

test("W16: From names the missing account; Send does nothing until the person has chosen another one", async () => {
  const server = draftServer(), screen = await openScreen(server.answer, null, { accounts, gone });
  try {
    await screen.store.closeComposer({ save: false });
    server.drafts.set("d1", { ...draft });
    await screen.store.openComposer({ ...draft });
    await screen.settle(5);
    const from = screen.get("composer-account-select");
    assert.equal(from.value, "", "no other account is chosen");
    assert.match(from.innerHTML, /old@example\.com is no longer connected/u);
    await screen.composer.send(); await screen.settle(5);
    assert.equal(screen.called("MailRpc.sendMail").length, 0);
    assert.equal(screen.store.getState().composer.isOpen, true);
    from.value = "acc_2"; await from.fire("change");
    await screen.composer.send(); await screen.settle(5);
    assert.deepEqual(screen.called("MailRpc.sendMail").map((a) => a.accountId), ["acc_2"]);
  } finally { screen.leave(); }
});

test("W16: an account whose mail is switched off is not called removed", async () => {
  const screen = await openScreen(draftServer().answer, { ...draft }, { accounts, gone: [{ ...gone[0], off: true }] });
  try { assert.match(screen.get("composer-account-select").innerHTML, /Mail is switched off for old@example\.com/u); } finally { screen.leave(); }
});

test("W16: an account removed while the mail is being written is named after Send, and the text stays", async () => {
  const server = draftServer(); let removed = false;
  const screen = await openScreen((method, args) => {
    if (method === "MailRpc.getInboxes") return { accounts: removed ? accounts.slice(1) : accounts, gone: [{ accountId: "acc_1", email: "me@example.com" }] };
    if (method === "MailRpc.sendMail") { removed = true; throw Object.assign(new Error("gone"), { code: "ACCOUNT_REMOVED" }); }
    return server.answer(method, args);
  }, null, { accounts });
  try {
    await screen.addPerson("to", "bob@example.com");
    await screen.composer.send(); await screen.settle(5);
    assert.equal(screen.store.getState().composer.isOpen, true);
    assert.equal(screen.get("composer-account-select").value, "");
    assert.match(screen.get("composer-account-select").innerHTML, /me@example\.com is no longer connected/u);
  } finally { screen.leave(); }
});
