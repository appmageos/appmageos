// Signature, Undo and Print (docs/usage.md W13-W15) in the composer and the window.
import test from "node:test";
import assert from "node:assert/strict";
import { changeSignature, hasSignature, signatureHtml } from "../src/client/signature.js";
import { printableMail } from "../src/client/printMail.js";
import { MailSettingsDialog } from "../src/client/components/MailSettingsDialog.js";
import { draftServer, openScreen, ScreenElement } from "./helpers/composer-screen.js";

const accounts = [{ accountId: "acc_1", accountLabel: "Me", email: "me@example.com", signature: "Ada <Lovelace>\nEngines & Co" }, { accountId: "acc_2", accountLabel: "Work", email: "w@example.com", signature: "A. Lovelace" }, { accountId: "acc_3", accountLabel: "Bare", email: "b@example.com" }];
const editorOf = (screen) => screen.get("composer-editor").innerHTML;

test("W13: a new mail has its account's signature as text, and a mail left untouched makes no draft", async () => {
  const server = draftServer(), screen = await openScreen(server.answer, null, { accounts });
  try {
    assert.match(editorOf(screen), /-- <br>Ada &lt;Lovelace&gt;<br>Engines &amp; Co/u);
    assert.equal(await screen.composer.saveForLeaving(), true);
    assert.equal(server.drafts.size, 0);
  } finally { screen.leave(); }
});

test("W13: another sender signs with their own; a signature the person took out does not come back", async () => {
  const screen = await openScreen(() => ({}), null, { accounts });
  try {
    const choose = async (id) => { screen.get("composer-account-select").value = id; await screen.get("composer-account-select").fire("change"); };
    await choose("acc_2");
    assert.match(editorOf(screen), /A\. Lovelace/u); assert.doesNotMatch(editorOf(screen), /Engines/u);
    await choose("acc_3");
    assert.doesNotMatch(editorOf(screen), /Lovelace/u);
    await choose("acc_1");
    assert.match(editorOf(screen), /Engines/u);
    await screen.type("<p>Only this</p>");
    await choose("acc_2");
    assert.equal(editorOf(screen), "<p>Only this</p>");
  } finally { screen.leave(); }
});

test("W13: a reply is signed once, above the quoted mail; a saved draft and a mail link keep their text", async () => {
  const server = draftServer(), screen = await openScreen(server.answer, null, { accounts });
  try {
    await screen.store.closeComposer({ save: false });
    await screen.store.openReplyComposer({ id: "m", accountId: "acc_2", from: { address: "x@example.com" }, to: [], subject: "S", bodyText: "Old text" });
    const { bodyHtml } = screen.store.getState().composer.draft;
    assert.equal(bodyHtml.match(/A\. Lovelace/gu).length, 1);
    assert.ok(bodyHtml.indexOf("A. Lovelace") < bodyHtml.indexOf("Old text"));
    await screen.store.closeComposer({ save: false });
    await screen.store.openComposer({ draftId: "d1", revision: 1, accountId: "acc_1", to: [], cc: [], bcc: [], bodyHtml: "<p>As left</p>" });
    assert.equal(screen.store.getState().composer.draft.bodyHtml, "<p>As left</p>");
    await screen.store.closeComposer({ save: false });
    await screen.store.openComposer({ accountId: "acc_2", to: [], cc: [], bcc: [], bodyText: "<b>x</b>", bodyHtml: "" });
    assert.deepEqual([screen.store.getState().composer.draft.bodyText, screen.store.getState().composer.draft.bodyHtml], ["<b>x</b>\n\n-- \nA. Lovelace", ""], "the text of a link is never markup");
  } finally { screen.leave(); }
});

test("W13: a text written anew through mail.composer.write keeps the signature", async () => {
  const screen = await openScreen(() => ({}), null, { accounts });
  try {
    await screen.composer.writeOpenDraft({ body: "Dear Bob" });
    assert.match(editorOf(screen), /^<p>Dear Bob<\/p><p>-- <br>Ada/u);
    await screen.composer.writeOpenDraft({ body: "Bye\n\n-- \nAda <Lovelace>\nEngines & Co" });
    assert.equal(editorOf(screen).match(/Engines/gu).length, 1);
  } finally { screen.leave(); }
});

test("W13: the signature is found the way the editor writes it", () => {
  const written = `<p dir="auto">Hi</p><p dir="auto">--&nbsp;<br>Ada "The" O'Neil</p><hr><blockquote>Ada</blockquote>`;
  assert.equal(hasSignature(written, `Ada "The" O'Neil`), true);
  assert.equal(changeSignature(written, `Ada "The" O'Neil`, "B"), `<p dir="auto">Hi</p>${signatureHtml("B")}<hr><blockquote>Ada</blockquote>`);
  assert.equal(changeSignature("<p>Hi</p><hr><p>q</p>", "", "B"), `<p>Hi</p>${signatureHtml("B")}<hr><p>q</p>`);
});

test("W13: the signature is found and changed in the text of the real editor, which gives each line break a direction", () => {
  const html = '<p dir="auto">Hello</p><p dir="auto">-- <br dir="auto">Me<br dir="auto">Main</p>';
  assert.equal(hasSignature(html, "Me\nMain"), true);
  assert.equal(changeSignature(html, "Me\nMain", "Other"), `<p dir="auto">Hello</p>${signatureHtml("Other")}`);
});

test("W14: after Send the mail can be taken back, and is open again as it was", async () => {
  const server = draftServer();
  let outbox = [{ id: "out_1", status: "waiting", reason: { code: "HELD" }, draft: {} }];
  const screen = await openScreen((method, args) => {
    if (method === "MailRpc.sendMail") return { success: false, queued: true, outboxId: "out_1", undoUntil: "2026-12-23T10:00:10Z" };
    if (method === "MailRpc.getOutbox") return outbox;
    if (method === "MailRpc.editOutbox") { outbox = []; server.drafts.set("back", { draftId: "back", revision: 1, accountId: "acc_1", to: [{ address: "bob@example.com" }], subject: "S", bodyHtml: "<p>x</p>", bodyText: "x" }); return { success: true, draftId: "back" }; }
    return server.answer(method, args);
  });
  try {
    await screen.addPerson("to", "bob@example.com");
    await screen.composer.send(); await screen.settle(5);
    assert.equal(screen.called("MailRpc.sendMail")[0].undo, true);
    assert.equal(screen.store.getState().composer.isOpen, false);
    assert.equal(screen.store.getState().actionReport.undo, "out_1");
    assert.equal(await screen.store.undoSend(), true);
    assert.deepEqual([screen.store.getState().composer.isOpen, screen.store.getState().composer.draft.subject, screen.store.getState().actionReport], [true, "S", null]);
  } finally { screen.leave(); }
});

test("W14: once the mail went, Undo is gone; when it could not go, the reason is said", async () => {
  let outbox = [{ id: "o", status: "waiting", reason: { code: "HELD" } }];
  const screen = await openScreen((method) => method === "MailRpc.getOutbox" ? outbox : {});
  try {
    screen.store.mailLeft({ success: false, queued: true, outboxId: "o", undoUntil: "x" }); await screen.settle(5);
    assert.equal(screen.store.getState().actionReport.undo, "o");
    outbox = [{ id: "o", status: "failed", reason: { code: "SIGN_IN", text: "The account needs you to sign in again." } }];
    await screen.store.refreshOutbox();
    assert.equal(screen.store.getState().actionReport.undo, undefined);
    assert.ok(screen.store.getState().actionReport.notice);
    outbox = [{ id: "o", status: "waiting", reason: { code: "HELD" } }];
    screen.store.mailLeft({ success: false, queued: true, outboxId: "o", undoUntil: "x" });
    await screen.settle(5);
    assert.equal(screen.store.getState().actionReport.undo, "o");
    outbox = [];
    await screen.store.refreshOutbox();
    assert.equal(screen.store.getState().actionReport, null);
  } finally { screen.leave(); }
});

test("W13, W14: Signature and Sending stores what was typed for each account, and stays open when it can't", async () => {
  const calls = []; let fail = true;
  const screen = await openScreen((method, args) => { if (method === "MailRpc.setMailSettings") { if (fail) throw new Error("EIO"); calls.push(args); } return {}; }, null, { accounts });
  try {
    const dialog = new MailSettingsDialog(screen.store), get = (id) => dialog.container.querySelector(id);
    globalThis.document.activeElement = new ScreenElement("button");
    assert.equal(dialog.open("acc_2"), true);
    assert.equal(get("#mail-signature-text").value, "A. Lovelace");
    get("#mail-signature-text").value = "New"; await get("#mail-signature-text").fire("input");
    get("#mail-signature-account").value = "acc_3"; await get("#mail-signature-account").fire("change");
    assert.equal(get("#mail-signature-text").value, "");
    get("#mail-undo-seconds").value = "30";
    await get("#mail-settings-save").click(); await screen.settle(5);
    assert.equal(dialog.isOpen, true);
    assert.equal(get(".mail-settings-error").textContent, "This could not be saved. Try again.");
    fail = false;
    assert.equal(await dialog.save(30), true);
    assert.deepEqual(calls, [{ accountId: "acc_2", signature: "New", moreSignatures: [] }, { undoSeconds: 30 }]);
    assert.equal(dialog.isOpen, false);
  } finally { screen.leave(); }
});

test("W15: what is printed has the people and the text, and nothing of the mail that loads or runs", () => {
  const before = globalThis.window;
  globalThis.window = { ...before, DOMPurify: { addHook() {}, removeHook() {}, sanitize: (html, limits) => html.replace(/<(\/?)(\w+)[^>]*>/gu, (tag, end, name) => limits.ALLOWED_TAGS.includes(name) ? `<${end}${name}>` : "") } };
  try {
    const html = printableMail([{ subject: "<i>S</i>", from: { name: "Ada", address: "ada@example.org" }, to: ["bob@example.org"], date: "d", bodyHtml: `<p>Hi</p><img src="https://track.example/x.png"><script>alert(1)</script><style>@import "x"</style>`, attachments: [{ filename: "a.pdf" }] }]);
    assert.match(html, /Ada &lt;ada@example\.org&gt;/u); assert.match(html, /<p>Hi<\/p>/u); assert.match(html, /a\.pdf/u); assert.match(html, /&lt;i&gt;S/u);
    assert.doesNotMatch(html, /<img|<script|<style|track\.example/u);
  } finally { globalThis.window = before; }
});
