// Templates and the choice of a signature in the composer (docs/usage.md W13, W18).
import test from "node:test";
import assert from "node:assert/strict";
import { templateBody, withTemplate } from "../src/client/templates.js";
import { signatureHtml } from "../src/client/signature.js";
import { MailSettingsDialog } from "../src/client/components/MailSettingsDialog.js";
import { openScreen, ScreenElement } from "./helpers/composer-screen.js";

const accounts = [{ accountId: "acc_1", accountLabel: "Me", email: "me@example.com", signature: "Ada Lovelace", moreSignatures: [{ name: "Short", text: "A." }] }, { accountId: "acc_2", accountLabel: "Work", email: "w@example.com", signature: "Office" }];
const TEMPLATE = { id: "t1", name: "Thanks <all>", subject: "Thank you", bodyHtml: "<p>Many thanks</p>" };
const press = (screen, menu, what, index = null) => screen.get(menu).fire("click", { target: { closest: () => ({ getAttribute: (name) => (name === "data-choose" ? what : index) }) } });
const body = (screen) => screen.get("composer-editor").innerHTML;
const answer = (more = {}) => (method, args) => (method === "MailRpc.getTemplates" ? { templates: [TEMPLATE] } : more[method]?.(args) ?? {});

test("a template goes to the start of an empty mail or reply, never over something written", () => {
  const sign = signatureHtml("Ada");
  assert.equal(withTemplate(`<p><br></p>${sign}`, "<p>T</p>"), `<p>T</p>${sign}`);
  assert.equal(withTemplate(sign, "<p>T</p>"), `<p>T</p>${sign}`);
  assert.equal(withTemplate("<p></p><hr><blockquote>q</blockquote>", "<p>T</p>"), "<p>T</p><hr><blockquote>q</blockquote>");
  assert.equal(withTemplate("", "<p>T</p>"), "<p>T</p>");
  assert.equal(withTemplate(`<p>Written</p>${sign}`, "<p>T</p>"), null);
  assert.equal(templateBody("<p>Mine</p><hr><blockquote>private</blockquote>"), "<p>Mine</p>");
});

test("a template takes the place of the empty line of the real editor, which gives each line break a direction", () => {
  assert.equal(withTemplate('<p dir="auto"><br dir="auto"></p><p dir="auto">-- <br dir="auto">Me</p>', "<p>Dear all,</p>"), '<p>Dear all,</p><p dir="auto">-- <br dir="auto">Me</p>');
});

test("W18: choosing a template fills text and subject, keeps the signature, and keeps a subject that is there", async () => {
  const screen = await openScreen(answer(), null, { accounts });
  try {
    await screen.get("btn-templates").click();
    assert.match(screen.get("templates-menu").innerHTML, /Thanks &lt;all&gt;/u);
    await press(screen, "templates-menu", "use", "0");
    assert.equal(body(screen), `<p>Many thanks</p>${signatureHtml("Ada Lovelace")}`);
    assert.equal(screen.get("composer-subject-input").value, "Thank you");
    screen.get("composer-subject-input").value = "Mine";
    await press(screen, "templates-menu", "use", "0");
    assert.equal(screen.get("composer-subject-input").value, "Mine");
    assert.ok(body(screen).startsWith("<p>Many thanks</p>") && body(screen).endsWith("<p>Many thanks</p>"), "nothing written is lost");
  } finally { screen.leave(); }
});

test("W18: a mail is saved as a template without its signature; an existing name is asked about", async () => {
  const saved = [];
  const screen = await openScreen(answer({ "MailRpc.saveTemplate": (args) => { saved.push(args); return {}; } }), null, { accounts });
  try {
    let yes = false;
    screen.store.prompt = async () => "thanks <ALL>"; screen.store.confirm = async () => yes;
    await screen.type(`<p>Hello</p>${signatureHtml("Ada Lovelace")}`);
    await screen.get("btn-templates").click();
    await press(screen, "templates-menu", "save"); await screen.settle(5);
    assert.deepEqual(saved, []);
    yes = true;
    await press(screen, "templates-menu", "save"); await screen.settle(5);
    assert.deepEqual(saved, [{ id: "t1", name: "thanks <ALL>", subject: "", bodyHtml: "<p>Hello</p>" }]);
  } finally { screen.leave(); }
});

test("W13: another signature or none is chosen for this mail; another sender then signs with their own", async () => {
  const screen = await openScreen(answer(), null, { accounts });
  try {
    await screen.get("btn-signature").click();
    assert.match(screen.get("signature-menu").innerHTML, /aria-checked="true"[^>]*data-choose="0"/u);
    await press(screen, "signature-menu", "1");
    assert.ok(body(screen).includes(signatureHtml("A.")) && !body(screen).includes("Lovelace"));
    screen.get("composer-account-select").value = "acc_2"; await screen.get("composer-account-select").fire("change");
    assert.ok(body(screen).includes("Office") && !body(screen).includes("A."));
    await screen.get("btn-signature").click();
    await press(screen, "signature-menu", "none");
    assert.doesNotMatch(body(screen), /-- /u);
  } finally { screen.leave(); }
});

test("W13: Signature and Sending adds, names and removes signatures of an account; an empty one is not kept", async () => {
  const calls = [];
  const screen = await openScreen((method, args) => { if (method === "MailRpc.setMailSettings") calls.push(args); return {}; }, null, { accounts });
  try {
    const dialog = new MailSettingsDialog(screen.store), get = (id) => dialog.container.querySelector(id);
    globalThis.document.activeElement = new ScreenElement("button");
    dialog.open("acc_1");
    get("#mail-signature-which").value = "1"; await get("#mail-signature-which").fire("change");
    assert.deepEqual([get("#mail-signature-text").value, get("#mail-signature-name").value], ["A.", "Short"]);
    await get("#mail-signature-add").click();
    get("#mail-signature-text").value = "Regards\nAda"; await get("#mail-signature-text").fire("input");
    await get("#mail-signature-add").click();
    await dialog.save(10);
    assert.deepEqual(calls[0], { accountId: "acc_1", signature: "Ada Lovelace", moreSignatures: [{ name: "Short", text: "A." }, { name: "Regards", text: "Regards\nAda" }] });
  } finally { screen.leave(); }
});
