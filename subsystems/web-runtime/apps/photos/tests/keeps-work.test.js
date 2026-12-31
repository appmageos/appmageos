// Spec: docs/usage.md "Saving" and "Several pictures at once".
import test from "node:test";
import assert from "node:assert/strict";
import { photosApp, pictureFile, plain } from "./helpers/photos-screen.js";
import { pictureKind } from "../../system-ui-server/tests/helpers/software-canvas.js";

const A = "/home/u/Pictures/a.png", B = "/home/u/Pictures/b.png", COPY = "/home/u/Pictures/copy.png";
const red = pictureFile(6, 4, (x) => (x === 0 ? [0, 0, 255, 255] : [255, 0, 0, 255])), green = pictureFile(5, 5, plain(0, 255, 0, 255));
const bytes = (screen, file) => Buffer.from(screen.disk.get(file));
const problem = (code) => Object.assign(new Error(`${code}: raw system words`), { code });

test("another tab in front keeps this tab's edits, its undo and its own picture", { timeout: 60_000 }, async () => {
  const screen = await photosApp({ files: { [A]: red, [B]: green }, open: [A, B] });
  const { app } = screen;
  const [a, b] = app.documentTabs;
  app.selectTab(a.id); await app.editorReady;
  await screen.run("photos.transform", { kind: "rotation", amount: 90 });
  await screen.run("photos.adjustment.set", { property: "brightness", value: 50 });
  assert.equal(a.dirty, true);
  app.selectTab(b.id); await app.editorReady;
  assert.deepEqual([app.source.width, app.rotation, app.adjustments.brightness, app.model.isDirty, app.history.canUndo], [5, 0, 100, false, false]);
  app.selectTab(a.id); await app.editorReady;
  assert.deepEqual([app.source.width, app.rotation, app.adjustments.brightness, app.model.isDirty], [6, 90, 50, true]);
  await screen.run("photos.undo"); await screen.run("photos.undo");
  assert.deepEqual([app.rotation, app.adjustments.brightness], [0, 100]);
  screen.close();
});

test("closing saves the edits of a tab that is not in front, and no other tab's picture", { timeout: 60_000 }, async () => {
  const screen = await photosApp({ files: { [A]: red, [B]: green }, open: [A], answer: (message) => (/Replac|replaces/u.test(message) ? "replace" : "save") });
  const { app } = screen;
  await screen.run("photos.transform", { kind: "flipX" });
  await app.loadFile(B); await app.editorReady;
  assert.equal(await app.unsavedGuard.confirmClose(), true);
  assert.deepEqual(screen.pixel(A, 5, 0), [0, 0, 255, 255], "the flipped picture is in the file");
  assert.deepEqual(bytes(screen, B), Buffer.from(green));
  screen.close();
});

test("the first Save over an opened photo asks; Cancel keeps the file and the edits", { timeout: 60_000 }, async () => {
  let reply = null;
  const screen = await photosApp({ files: { [A]: red }, open: A, answer: () => reply, pick: () => COPY });
  await screen.run("photos.transform", { kind: "flipX" });
  await screen.app.saveActiveFile();
  assert.equal(screen.asked.length, 1);
  assert.deepEqual([bytes(screen, A).equals(Buffer.from(red)), screen.app.currentTab.dirty], [true, true]);
  reply = "save-as";
  await screen.app.saveActiveFile();
  assert.deepEqual([bytes(screen, A).equals(Buffer.from(red)), screen.app.currentTab.path, screen.app.currentTab.dirty], [true, COPY, false]);
  assert.deepEqual(screen.pixel(COPY, 5, 0), [0, 0, 255, 255]);
  // The copy is the person's own file: no more questions.
  await screen.run("photos.transform", { kind: "flipX" });
  await screen.app.saveActiveFile();
  assert.equal(screen.asked.length, 2);
  assert.deepEqual(screen.pixel(COPY, 0, 0), [0, 0, 255, 255]);
  screen.close();
});

test("a Save without edits writes nothing", { timeout: 60_000 }, async () => {
  const screen = await photosApp({ files: { [A]: red }, open: A });
  await screen.app.saveActiveFile();
  assert.deepEqual([screen.asked.length, screen.calls.filter(([m]) => /write|Upload/u.test(m)).length], [0, 0]);
  screen.close();
});

test("a failed save says why in plain words and keeps file, name and edits", { timeout: 60_000 }, async () => {
  for (const [code, words] of [["ENOSPC", /no space left/u], ["EACCES", /permission/u], ["EROFS", /read-only/u]]) {
    const screen = await photosApp({ files: { [A]: red }, open: A, answer: () => "replace", pick: () => COPY, fail: (method) => (method === "writeFileVerified" ? problem(code) : null) });
    await screen.run("photos.transform", { kind: "flipX" });
    assert.equal((await screen.app.saveActiveFile()).saved, false);
    assert.equal((await screen.app.saveActiveFileAs()).saved, false);
    assert.equal(screen.alerts.length, 2);
    for (const text of screen.alerts) { assert.match(text, words); assert.doesNotMatch(text, /raw system words|E[A-Z]{4,}/u); }
    const tab = screen.app.currentTab;
    assert.deepEqual([tab.path, tab.dirty, bytes(screen, A).equals(Buffer.from(red))], [A, true, true]);
    // The close question fails the same way: told once, window stays.
    screen.app.askUnsaved = async () => "save";
    assert.equal(await screen.app.unsavedGuard.confirmClose(), false);
    assert.equal(screen.alerts.length, 3);
    screen.close();
  }
});

test("a file another window changed is not overwritten without a question", { timeout: 60_000 }, async () => {
  const answers = ["replace", null];
  const screen = await photosApp({ files: { [A]: red }, open: A, answer: () => answers.shift() });
  await screen.run("photos.transform", { kind: "flipX" });
  screen.disk.set(A, Buffer.from(green));
  await screen.app.saveActiveFile();
  assert.match(screen.asked[1].message, /changed by another window/u);
  assert.deepEqual([bytes(screen, A).equals(Buffer.from(green)), screen.app.currentTab.dirty], [true, true]);
  await assert.rejects(screen.run("photos.save", { replace: true, document: screen.doc() }), { code: "FILE_CHANGED" });
  screen.close();
});

test("an edit made while the file is being written stays unsaved", { timeout: 60_000 }, async () => {
  const screen = await photosApp({ files: { [A]: red }, open: A, answer: () => "replace" });
  await screen.run("photos.transform", { kind: "flipX" });
  const { rpc } = screen.app;
  screen.app.rpc = async (name, params) => { if (/writeFileVerified/u.test(name)) screen.app.model.transform("flipY"); return rpc(name, params); };
  assert.equal((await screen.app.saveActiveFile()).saved, true);
  assert.equal(screen.app.currentTab.dirty, true);
  screen.close();
});

test("the Assistant replaces an original or any other existing file only when it says so", { timeout: 60_000 }, async () => {
  const screen = await photosApp({ files: { [A]: red, [B]: green }, open: A });
  await screen.run("photos.transform", { kind: "flipX" });
  await assert.rejects(screen.run("photos.save"), { code: "ORIGINAL_NOT_REPLACED" });
  await assert.rejects(screen.run("photos.save", { filePath: B }), { code: "FILE_EXISTS" });
  await assert.rejects(screen.run("photos.export", { filePath: B }), { code: "FILE_EXISTS" });
  assert.deepEqual([bytes(screen, A).equals(Buffer.from(red)), bytes(screen, B).equals(Buffer.from(green)), screen.app.currentTab.dirty], [true, true, true]);
  await screen.run("photos.save", { replace: true, document: screen.doc() });
  assert.deepEqual(screen.pixel(A, 5, 0), [0, 0, 255, 255]);
  assert.equal(screen.asked.length, 0);
  screen.close();
});

test("a large picture is written in pieces", { timeout: 60_000 }, async () => {
  // Noise does not compress: about 9 MB, more than one verified write holds.
  let seed = 7;
  const noise = () => { seed = Math.imul(seed, 1103515245) + 12345 | 0; return seed >>> 16 & 255; };
  const big = pictureFile(1800, 1300, () => [noise(), noise(), noise(), noise() | 1]);
  assert.ok(big.length > 8 * 1024 * 1024);
  const parts = [];
  const screen = await photosApp({ files: { [A]: big }, open: A });
  const { rpc } = screen.app;
  screen.app.rpc = async (name, params) => {
    if (/beginUpload/u.test(name)) return { uploadId: "u", chunkMaxBytes: 1 << 20 };
    if (/appendUpload/u.test(name)) { parts.push(Buffer.from(params.contentBase64, "base64")); return {}; }
    if (/finishUpload/u.test(name)) { screen.disk.set(COPY, Buffer.concat(parts)); return { success: true, sha256: params.expectedSha256, bytes: params.expectedBytes }; }
    return rpc(name, params);
  };
  await screen.run("photos.save", { filePath: COPY });
  assert.ok(bytes(screen, COPY).equals(Buffer.from(big)));
  screen.close();
});

test("a new tab is empty, painting starts a sheet, and an unreadable file says so", { timeout: 60_000 }, async () => {
  const screen = await photosApp({ files: { [A]: Buffer.from("not a picture at all") } });
  assert.equal(screen.app.model.hasImage, false);
  await screen.run("photos.workspace.set", { workspace: "paint" });
  assert.deepEqual([screen.app.source.width, screen.app.currentTab.dirty], [1280, false]);
  const texts = { strong: {}, span: {} };
  screen.app.empty.querySelector = (tag) => texts[tag];
  await screen.app.loadFile(A); await screen.app.editorReady;
  assert.match(texts.strong.textContent, /“a\.png” can't be shown/u);
  assert.equal(screen.app.model.hasImage, false);
  assert.equal((await screen.app.saveActiveFile()).saved, false);
  assert.equal(bytes(screen, A).toString(), "not a picture at all");
  assert.equal(pictureKind(bytes(screen, A)), "unknown");
  screen.close();
});
