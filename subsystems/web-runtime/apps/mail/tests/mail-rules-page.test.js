// The Rules dialog (docs/usage.md M15).
import test from "node:test";
import assert from "node:assert/strict";
import { MailRulesDialog } from "../src/client/components/MailRulesDialog.js";
import { openScreen, ScreenElement } from "./helpers/composer-screen.js";

const accounts = [{ accountId: "acc_1", accountLabel: "Me", email: "me@example.com", folders: [{ id: "inbox", name: "Inbox", role: "inbox" }, { id: "folder_1", name: "<Shop>", role: "server" }, { id: "trash", name: "Trash", role: "trash" }] }];
const RULE = { id: "r1", name: "from:shop", search: "from:shop", on: true, match: { from: "shop" }, move: "folder_1", folderName: "<Shop>", read: false, star: false };

test("the list shows each rule and what the rules did; a rule is deleted only after a question", async () => {
  let yes = false;
  const screen = await openScreen((method) => (method === "MailRpc.getRules" ? { rules: [RULE], done: [{ at: "2031-01-08T08:00:00.000Z", rule: "from:shop", subject: "<b>Offer</b>", from: "Shop", did: ["move"], to: "<Shop>" }] } : {}), null, { accounts });
  try {
    globalThis.document.activeElement = new ScreenElement("button");
    const dialog = new MailRulesDialog(screen.store);
    await dialog.open();
    const html = dialog.container.innerHTML;
    assert.ok(html.includes("move to &lt;Shop&gt;") && html.includes("&lt;b&gt;Offer") && html.includes("moved to &lt;Shop&gt;"));
    screen.store.confirm = async () => yes;
    await dialog.act("delete", RULE);
    assert.equal(screen.called("MailRpc.deleteRule").length, 0);
    yes = true;
    await dialog.act("delete", RULE);
    assert.deepEqual(screen.called("MailRpc.deleteRule"), [{ id: "r1" }]);
    await dialog.act("on", RULE);
    assert.deepEqual([screen.called("MailRpc.saveRule")[0].on, screen.called("MailRpc.saveRule")[0].match], [false, { from: "shop" }]);
  } finally { screen.leave(); }
});

test("a rule from a mail shows the mails it fits before it is saved, and offers no Trash or Spam", async () => {
  const screen = await openScreen((method) => (method === "MailRpc.previewRule" ? { count: 1, more: false, messages: [{ subject: "<i>Hi</i>", from: { address: "shop@example.com" } }] } : method === "MailRpc.getRules" ? { rules: [], done: [] } : {}), null, { accounts });
  try {
    globalThis.document.activeElement = new ScreenElement("button");
    const dialog = new MailRulesDialog(screen.store), get = (id) => dialog.container.querySelector(id);
    await dialog.open({ match: { from: "shop@example.com" } }); await screen.settle(5);
    assert.deepEqual(screen.called("MailRpc.previewRule"), [{ match: { from: "shop@example.com" } }]);
    assert.ok(get(".mail-rule-found").innerHTML.includes("&lt;i&gt;Hi"));
    assert.deepEqual([...dialog.container.innerHTML.matchAll(/<option value="([^"]*)"/gu)].map((m) => m[1]), ["", "archive", "folder_1"]);
    assert.equal(screen.called("MailRpc.saveRule").length, 0);
    get("#mail-rule-move").value = "folder_1";
    assert.equal(await dialog.save(), true);
    const [sent] = screen.called("MailRpc.saveRule");
    assert.deepEqual([sent.match, sent.move, sent.useNow, sent.on], [{ from: "shop@example.com" }, "folder_1", false, true]);
  } finally { screen.leave(); }
});

test("a rule that has stopped says why; what a rule did can be undone from the list", async () => {
  const done = [{ id: 7, at: "2031-01-08T08:00:00.000Z", rule: "r", subject: "<b>Offer</b>", from: "Shop", did: ["move"], to: "Shop" }, { id: 8, at: "2031-01-08T08:00:00.000Z", rule: "r", subject: "Old", from: "Shop", did: ["move"], to: "Shop", undone: true }, { id: 9, at: "2031-01-08T08:00:00.000Z", rule: "r", subject: "None", from: "Shop", did: [], failed: true }];
  const screen = await openScreen((method) => (method === "MailRpc.getRules" ? { rules: [{ ...RULE, folderGone: true }, { ...RULE, id: "r2", noMails: true }], done } : {}), null, { accounts });
  try {
    globalThis.document.activeElement = new ScreenElement("button");
    const dialog = new MailRulesDialog(screen.store);
    await dialog.open();
    const html = dialog.container.innerHTML;
    assert.ok(html.includes("Its folder is gone, so this rule has stopped") && html.includes("say which mails it is for"));
    assert.deepEqual([...html.matchAll(/data-do="undo" data-id="(\d+)"/gu)].map((m) => m[1]), ["7"]);
    assert.ok(html.includes("Undo for &lt;b&gt;Offer"));
    // A line runs the way the page does: one that chose its own direction hung out of the list in Arabic.
    assert.ok(!html.includes("<li dir=") && html.includes("<bdi data-i18n-skip>&lt;b&gt;Offer&lt;/b&gt;</bdi>"));
    const button = new ScreenElement("button"); button.setAttribute("data-do", "undo"); button.setAttribute("data-id", "7");
    await dialog.container.querySelector(".mail-rules-card").fire("click", { target: { closest: () => button } }); await screen.settle(5);
    assert.deepEqual(screen.called("MailRpc.undoRule"), [{ id: 7 }]);
  } finally { screen.leave(); }
});
