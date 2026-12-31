// Mail usage.md W4: the people and files shown in the composer are the ones the mail goes to and carries.
import test from "node:test";
import assert from "node:assert/strict";
import { draftServer, openScreen, screenFile } from "./helpers/composer-screen.js";

const people = (...names) => names.map(n => ({ name: n, address: `${n.toLowerCase()}@example.com` }));

test("W4: ✕ takes exactly the person it stands on, the pill goes with them, and pressing again takes the next one asked for", async () => {
  const s = await openScreen(() => ({}), { accountId: "acc_1", to: people("Ana"), cc: people("Bo", "Cy", "Di"), bcc: [] });
  try {
    await s.pressRemove("cc", 0);
    assert.deepEqual(s.pills("cc"), ["Cy", "Di"], "the pill left the screen");
    await s.pressRemove("cc", 1);
    assert.deepEqual(s.pills("cc"), ["Cy"]);
    assert.deepEqual(s.store.getState().composer.draft.cc.map(r => r.name), ["Cy"], "the mail goes to who is shown");
  } finally { s.leave(); }
});

test("W4: people typed in are removed by their own ✕ too, also after another one was removed", async () => {
  const s = await openScreen(() => ({}), { accountId: "acc_1", to: [], cc: [], bcc: [] });
  try {
    for (const a of ["a@example.com", "b@example.com", "c@example.com"]) await s.addPerson("to", a);
    await s.pressRemove("to", 0);
    await s.pressRemove("to", 0);
    assert.deepEqual(s.pills("to"), ["c@example.com"]);
    assert.deepEqual(s.store.getState().composer.draft.to.map(r => r.address), ["c@example.com"]);
    await s.addPerson("to", "C@example.com");
    assert.equal(s.pills("to").length, 1, "the same address is not added twice");
    await s.get("to-input").fire("keydown", { key: "Backspace" });
    assert.deepEqual(s.pills("to"), []);
  } finally { s.leave(); }
});

test("W4: an attached file is shown at once and can be taken off again; one that can't be read is named, not dropped silently", async () => {
  const s = await openScreen(draftServer().answer, { accountId: "acc_1", to: people("Ana"), cc: [], bcc: [], attachments: [] });
  try {
    await s.composer._processAttachedFiles([screenFile("plan.pdf", "hello"), screenFile("gone.pdf", "hello", { gone: true }), screenFile("map.png", "abc")]);
    assert.deepEqual(s.files(), ["plan.pdf", "map.png"]);
    assert.match(s.get("composer-toast-banner").textContent, /gone\.pdf|\{file\}/u);
    await s.pressRemove("attachments", 0);
    assert.deepEqual(s.files(), ["map.png"]);
    assert.deepEqual(s.store.getState().composer.draft.attachments.map(a => a.filename), ["map.png"]);
  } finally { s.leave(); }
});

test("W4: files copied in Files or another program are attached when pasted; text is left to the field", async () => {
  const server = draftServer();
  const s = await openScreen((method, args) => (method === "ClipboardRpc.read" ? { ok: true, kind: "files", paths: ["/home/a/by path.pdf"] } : server.answer(method, args)),
    { accountId: "acc_1", to: people("Ana"), cc: [], bcc: [], attachments: [] });
  const paste = async (types, files = [], text = "") => {
    let taken = false;
    await s.composer._pasteFiles({ clipboardData: { types, files, getData: () => text }, preventDefault() { taken = true; }, stopPropagation() {} });
    return taken;
  };
  try {
    assert.equal(await paste(["text/plain", "text/html"], [], "hello"), false);
    assert.equal(await paste(["text/html", "Files"], [screenFile("inline.png", "x")], "words with a picture"), false);
    assert.deepEqual(s.files(), []);
    assert.equal(await paste(["Files"], [screenFile("plan.pdf", "hello"), screenFile("map.png", "abc")]), true);
    assert.deepEqual(s.files(), ["plan.pdf", "map.png"]);
    assert.equal(await paste(["Files"]), true);
    assert.deepEqual(s.store.getState().composer.draft.attachments.map(a => a.filename), ["plan.pdf", "map.png", "by path.pdf"], "the page did not get the file itself");
  } finally { s.leave(); }
});

test("W4: Ctrl+Enter sends one copy however often the composer was opened before", async () => {
  const s = await openScreen(draftServer().answer, { accountId: "acc_1", to: people("Ana"), subject: "x" });
  try {
    for (let i = 0; i < 3; i += 1) { await s.store.closeComposer(); await s.store.openComposer({ accountId: "acc_1", to: people("Ana"), cc: [], bcc: [], subject: "x" }); await s.settle(5); }
    const enter = { key: "Enter", ctrlKey: true };
    await s.composer.container.fire("keydown", enter);
    await s.get(".mail-composer-window").fire("keydown", enter);
    await s.settle(20);
    assert.equal(s.called("MailRpc.sendMail").length, 1);
  } finally { s.leave(); }
});
