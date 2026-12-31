// Mail usage.md W1-W3: what a person writes is one draft, saved by itself, and leaving Mail in any way loses none of it.
import test from "node:test";
import assert from "node:assert/strict";
import { draftServer, openScreen, screenFile } from "./helpers/composer-screen.js";
import { MailDraftSession } from "../src/client/MailDraftSession.js";
import { OsMailApp } from "../src/client/components/OsMailApp.js";

const ana = { name: "Ana", address: "ana@example.com" };
const blank = () => ({ accountId: "acc_1", to: [], cc: [], bcc: [], subject: "", bodyHtml: "", bodyText: "", attachments: [] });
const quick = (s) => Object.assign(s.composer.session, { delayMs: 5, longestMs: 20, retryMs: 20 });
async function withScreen(draft, run) {
  const server = draftServer();
  const s = await openScreen(server.answer, draft);
  quick(s);
  try { await run(s, server); } finally { s.leave(); }
}

test("W1: typing with pauses keeps one draft, with the last text", () => withScreen(blank(), async (s, server) => {
  for (const text of ["<p>Hello</p>", "<p>Hello Ana</p>", "<p>Hello Ana, about</p>"]) { await s.type(text); await s.settle(30); }
  assert.equal(server.drafts.size, 1);
  assert.equal([...server.drafts.values()][0].bodyHtml, "<p>Hello Ana, about</p>");
  assert.ok(server.drafts.values().next().value.revision >= 3);
}));

test("W1: a person or a file alone is saved too, with Bcc and what the mail answers", () => withScreen({ ...blank(), inReplyTo: "<a@x>", references: "<a@x>", threadId: "t1" }, async (s, server) => {
  await s.addPerson("bcc", "bo@example.com");
  await s.composer._processAttachedFiles([screenFile("notes.txt", "0123456789")]);
  await s.settle(40);
  const [draft] = server.drafts.values();
  assert.deepEqual(draft.bcc.map(r => r.address), ["bo@example.com"]);
  assert.equal(server.files.get(draft.attachments[0].id), "0123456789", "the whole file arrived, in its pieces");
  assert.deepEqual([draft.inReplyTo, draft.references, draft.threadId], ["<a@x>", "<a@x>", "t1"]);
}));

test("W1: Save Draft saves at once and says so", () => withScreen({ ...blank(), to: [ana] }, async (s, server) => {
  await s.get("btn-save-draft").click();
  await s.settle(5);
  assert.equal(server.drafts.size, 1);
  assert.match(s.get("draft-status-pill").textContent, /Draft saved/u);
}));

for (const [how, leave] of [
  ["the composer's ✕", s => s.get("btn-close-composer").click()],
  ["Escape, or another composer opening", s => s.store.closeComposer()],
  ["closing the window", async s => { s.composer.session.delayMs = 60000; assert.equal(await s.composer.saveForLeaving(), true); }],
  ["the window going away without asking", async s => { s.composer.destroy(); s.store.destroy(); await s.settle(10); }]
]) test(`W2: text typed a moment ago survives ${how}, also an address not yet confirmed with Enter`, () => withScreen(blank(), async (s, server) => {
  s.composer.session.delayMs = 60000; s.composer.session.longestMs = 60000;
  await s.type("<p>Do not lose me</p>");
  s.get("to-input").value = "ana@example.com";
  await leave(s);
  await s.settle(10);
  const [draft] = server.drafts.values();
  assert.equal(draft?.bodyHtml, "<p>Do not lose me</p>");
  assert.deepEqual(draft.to.map(r => r.address), ["ana@example.com"]);
}));

test("W2: the last text is saved when the window goes away while a save is running", () => withScreen(blank(), async (s, server) => {
  let release; const held = new Promise(r => { release = r; });
  server.beforeSave = () => { server.beforeSave = null; return held; };
  await s.type("<p>first</p>");
  await s.settle(15);
  await s.type("<p>first and last</p>");
  s.composer.destroy(); s.store.destroy();
  release();
  await s.settle(20);
  assert.equal(server.drafts.size, 1);
  assert.equal([...server.drafts.values()][0].bodyHtml, "<p>first and last</p>");
}));

test("W2: a draft that can't be saved keeps the composer open and says why; it is saved once the disk has room", () => withScreen(blank(), async (s, server) => {
  server.failSave = Object.assign(new Error("There is no space left on the disk, so the draft is not saved."), { code: "NO_SPACE" });
  await s.type("<p>keep me</p>");
  assert.equal(await s.store.closeComposer(), false);
  assert.equal(s.store.getState().composer.isOpen, true);
  assert.equal(await s.composer.saveForLeaving(), false, "the window stays too");
  assert.match(s.get("composer-toast-banner").textContent, /not saved/u);
  server.failSave = null;
  await s.settle(60);
  assert.equal([...server.drafts.values()][0].bodyHtml, "<p>keep me</p>", "tried again by itself");
  assert.equal(await s.store.closeComposer(), true);
}));

test("W2: a saved draft opens where it was left and stays the same draft", () => withScreen(blank(), async (s, server) => {
  await s.type("<p>part one</p>");
  await s.addPerson("cc", "cy@example.com");
  await s.store.closeComposer();
  const [id] = server.drafts.keys();
  assert.equal(await s.store.openDraft(id), true);
  await s.settle(5);
  quick(s);
  assert.deepEqual(s.pills("cc"), ["cy@example.com"]);
  assert.match(s.get("composer-editor").innerHTML, /part one/u);
  await s.type("<p>part one and two</p>");
  await s.store.closeComposer();
  assert.deepEqual([...server.drafts.keys()], [id]);
  assert.equal(server.drafts.get(id).bodyHtml, "<p>part one and two</p>");
}));

test("W2: a save before the editor has loaded keeps the draft's text", () => withScreen({ ...blank(), bodyHtml: "<p>long letter</p>" }, async (s, server) => {
  s.composer._editorReady = false;
  s.get("composer-editor").innerHTML = "";
  await s.addPerson("to", "ana@example.com");
  await s.composer.saveForLeaving();
  assert.equal([...server.drafts.values()][0].bodyHtml, "<p>long letter</p>");
}));

test("W3: a reply opened and left untouched leaves no draft; a discarded one goes to Trash", () => withScreen({ ...blank(), to: [ana], bodyHtml: "<blockquote>theirs</blockquote>" }, async (s, server) => {
  await s.store.closeComposer();
  assert.equal(s.called("MailRpc.saveDraft").length, 0);
  await s.store.openComposer(blank());
  await s.settle(5);
  await s.type("<p>never mind</p>");
  await s.composer.discard();
  assert.equal(s.store.getState().composer.isOpen, false);
  assert.equal(server.trashed.length, 1);
  assert.equal(s.called("MailRpc.moveMessages")[0].includeThread, false, "the conversation it answered stays");
}));

test("W3: a sent mail leaves no draft behind, and nothing saves after Send", () => withScreen({ ...blank(), to: [ana] }, async (s, server) => {
  await s.type("<p>bye</p>");
  await s.get("btn-send-mail").click();
  await s.settle(60);
  assert.equal(server.sent.length, 1);
  assert.ok(server.sent[0].draftId, "the server knows which draft this was");
  assert.equal(server.drafts.size, 0);
  assert.equal(s.store.getState().composer.isOpen, false);
}));

test("W3: with two windows on one draft both texts are kept", async () => {
  const server = draftServer();
  const save = args => server.answer("MailRpc.saveDraft", args);
  const first = new MailDraftSession({ save, read: () => ({ bodyHtml: "one" }) });
  first.changed(); await first.flush();
  const said = [];
  const second = new MailDraftSession({ save, read: () => ({ bodyHtml: "two" }), draftId: first.draftId, revision: first.revision, onState: x => { if (x.saved?.conflict) said.push(x); } });
  first.changed(); await first.flush();
  second.changed(); await second.flush();
  second.changed(); await second.flush();
  assert.deepEqual([...server.drafts.values()].map(d => d.bodyHtml).sort(), ["one", "two"]);
  assert.equal(said.length, 1, "told once; from then on it has its own draft");
  await first.stop(); await second.stop();
});

test("W2: closing the window stores the draft, also an address still being typed, and asks only when that fails", () => withScreen(blank(), async (s, server) => {
  s.composer.session.delayMs = 60000;
  const asked = [];
  const app = Object.assign(Object.create(OsMailApp.prototype), { store: s.store, composerModal: s.composer, config: { title: "Mail" }, askUnsaved: async (question) => { asked.push(question.message); return "cancel"; } });
  Object.defineProperty(app, "t", { value: (text) => text });
  assert.deepEqual(app.unsavedWork(), []);
  s.get("to-input").value = "ana@example.com";
  assert.equal(app.unsavedWork().length, 1);
  assert.equal(await app.unsavedGuard.confirmClose(), true);
  assert.deepEqual([[...server.drafts.values()][0].to.map(r => r.address), asked.length], [["ana@example.com"], 0]);
  server.failSave = Object.assign(new Error("full"), { code: "NO_SPACE" });
  await s.type("<p>keep me</p>");
  assert.equal(await app.unsavedGuard.confirmClose("logout"), false);
  assert.equal(asked.length, 1);
}));
