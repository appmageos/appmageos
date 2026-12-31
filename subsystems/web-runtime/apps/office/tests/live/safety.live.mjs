// Office, what could cost a person their work, on a running system: saving over a file that Office can't keep whole, the
// copy instead, closing with unsaved work, text that runs off the paper, and the recovery after the window's page process
// was ended the hard way. Everything is checked in the files, byte for byte where nothing may change, and happens in one
// new folder in Documents, removed at the end. The everyday jobs: everyday.live.mjs.
// Run: just test-app-script <instance> <uid> office/tests/live/safety.live.mjs
import assert from "node:assert/strict";
import { chown, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { LiveApp } from "./live-app.mjs";
import { ZipPackage } from "../../src/client/core/ZipPackage.js";
import { TYPE_AT_END } from "../by-hand.mjs";
import { foreignTabs, ownTabs } from "../own-tabs.mjs";
import { paragraph, smallDocx, table, textBoxes } from "../small-docx.mjs";

const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Office", name: "Office" });
const uid = Number(app.uid);
const directories = await app.rpc("FileManagerRpc.getUserDirectories");
const documents = directories.documents || directories.home, { gid } = await stat(documents);
const folder = await mkdtemp(path.join(documents, "appmage-live-office-"));
await chown(folder, uid, gid);
app.cleanup(() => rm(folder, { recursive: true, force: true }));
const at = name => path.join(folder, name);
const file = async (name, content) => { await writeFile(at(name), content); await chown(at(name), uid, gid); return at(name); };
const same = async (name, bytes) => Buffer.compare(await readFile(at(name)), Buffer.from(bytes)) === 0;
const text = async name => [...(await (await ZipPackage.open(new Uint8Array(await readFile(at(name))))).text("word/document.xml")).matchAll(/<w:t(?: [^>]*)?>([^<]*)<\/w:t>/gu)].map(([, words]) => words).join("|");

// ── The window ──
const state = async () => (await app.assistant("app.state.read", { id: "office.state" })).value;
const active = async () => (await state()).activeTab;
const document = async id => (await state()).tabs.find(tab => tab.id === id).document;
const by = code => ({ action: "eval", code });
const rest = ms => ({ action: "sleep", ms });
const key = name => ({ action: "key", selector: "body", key: name, ctrl: true });
const type = words => app.person([by(TYPE_AT_END(words)), rest(500)]);
const answer = action => { const selector = `.oud-actions [data-action="${action}"]`; return app.overlay([{ action: "wait", selector, state: "visible" }, rest(300), { action: "click", selector }]); };
const asked = async () => (await app.overlay([{ action: "wait", selector: ".oud-actions", state: "visible" }, by('return document.querySelector(".oud-actions").parentElement.innerText;')]))[1];
const bar = async () => (await app.person([by('return [...document.querySelectorAll(".live-doc-bar")].find(item => item.getClientRects().length)?.querySelector(".live-doc-bar-text").textContent || "";')]))[0];
const open = async name => {
  await app.assistant("office.document.open", { path: at(name) });
  return app.until(async () => { const tab = await active(); return tab?.path === at(name) && tab.view && tab; }, `${name} is not open`);
};
const closeWithoutSaving = async ({ id, dirty }) => app.assistant("office.tab.close", { tabId: id, ...(dirty ? { discardChanges: true, document: await document(id) } : {}) });
const closeOwn = async () => { for (const tab of ownTabs((await state()).tabs, folder)) await closeWithoutSaving(tab); };
const ready = () => app.until(async () => (await state()).phase === "ready", "Office is not ready");
/** Office opens earlier documents and recovered work by itself. That belongs to somebody: then nothing is tried here. */
const onlyOurs = async () => {
  const others = foreignTabs((await state()).tabs, folder);
  if (!others.length) return;
  app.stopped = `Office holds ${others.length} document(s) of this account; save or close them first`;
  app.target = null;   // its window stays open for them
  throw new Error(app.stopped);
};

// ── The page process ──
/** Processor time of the main thread of every page process, by its number. Drawing, on other threads, says nothing here. */
const pageProcesses = async () => {
  const found = new Map();
  for (const pid of (await readdir("/proc")).filter(name => /^\d+$/u.test(name))) {
    const line = await readFile(`/proc/${pid}/task/${pid}/stat`, "utf8").catch(() => ""), [, name, after = ""] = /^\d+ \((.*)\) (.*)$/su.exec(line) || [];
    if (name?.startsWith("WebKitWeb")) { const fields = after.split(" "); found.set(Number(pid), Number(fields[11]) + Number(fields[12])); }
  }
  return found;
};
const busyWhile = async act => {
  const before = await pageProcesses(), start = performance.now();
  await act();
  const seconds = (performance.now() - start) / 1000;
  return { seconds, ticks: new Map([...await pageProcesses()].map(([id, now]) => [id, now - (before.get(id) ?? now)])) };
};
/** The page process that does the work a surface is given: what the page adds by counting for 2.5 seconds, over what the process does anyway. */
const processOf = async run => {
  const usual = await busyWhile(() => new Promise(resolve => setTimeout(resolve, 2500)));
  const counting = await busyWhile(() => run([by("const end = performance.now() + 2500; let turns = 0; while (performance.now() < end) turns += 1; return turns;")]));
  const added = [...counting.ticks].map(([id, ticks]) => [id, Math.round(ticks - (usual.ticks.get(id) || 0) * counting.seconds / usual.seconds)]).sort((a, b) => b[1] - a[1]);
  const [[pid, ticks], next] = added;
  if (ticks < 120 || (next && next[1] > ticks / 2)) throw new Error(`Can't tell which process draws this page: ${JSON.stringify(added)}`);
  return pid;
};

const full = await smallDocx(paragraph("Before") + textBoxes(["Board", "Kitchen", "Garden", "Office"]) + paragraph("After"));
const WIDE = [4000, 4000, 4000, 4000], wide = await smallDocx(paragraph("before") + table([["one", "two", "three", "hidden words here"]], WIDE, { place: 'w:vertAnchor="text" w:horzAnchor="margin" w:tblpXSpec="center" w:tblpY="226"' }) + paragraph("after"));

try {
  await file("boxes.docx", full);
  await file("wide.docx", wide);
  const plain = await smallDocx(paragraph("Keep me"));
  await file("plain.docx", plain);

  await app.test("Saving a file Office can't keep whole asks; Cancel leaves it byte for byte", { job: "save", way: "person" }, async () => {
    await app.openFromLauncher();
    await ready();
    await onlyOurs();
    await open("boxes.docx");
    await app.until(bar, "No bar says what would be lost");
    assert.match(await bar(), /text box/u);
    await type(" more");
    await app.person([key("s")]);
    assert.match(await asked(), /3 text boxes with their text/u);
    await answer("cancel");
    await app.person([rest(800)]);
    assert.equal((await active()).dirty, true);
    assert.equal(await same("boxes.docx", full), true);
  });
  await app.test("The Assistant's save is refused, and a yes for another state of the document counts for nothing", { job: "save", way: "failure" }, async () => {
    const { id } = await open("boxes.docx"), before = await document(id);
    await assert.rejects(app.assistant("office.document.save"), /with this document: \{/u);
    await assert.rejects(app.assistant("office.document.save", { onLoss: "replace" }));
    await app.assistant("office.writer.append-plain-text", "A line more");
    await assert.rejects(app.assistant("office.document.save", { onLoss: "replace", document: before }));
    assert.equal(await same("boxes.docx", full), true);
    assert.deepEqual((await readdir(folder)).filter(name => name.includes("original")), []);
  });
  await app.test("The Assistant saves a copy, and the original stays byte for byte", { job: "save-as", way: "assistant" }, async () => {
    const { notKept } = await app.assistant("office.document.save-as", { path: at("copy.docx") });
    assert.match(String(notKept), /text boxes/u);
    assert.equal(await same("boxes.docx", full), true);
    assert.match(await text("copy.docx"), /Before.*more.*A line more/u);
    await closeOwn();
  });
  await app.test("Replace the Original keeps the untouched file beside it", { job: "save", way: "person" }, async () => {
    await open("boxes.docx");
    await app.until(bar, "No bar says what would be lost");
    await type(" changed");
    await app.person([key("s")]);
    await answer("replace");
    await app.until(async () => (await active())?.dirty === false, "The tab still counts as unsaved");
    assert.equal(await same("boxes (original).docx", full), true);
    assert.match(await text("boxes.docx"), /After changed/u);
    await closeOwn();
  });
  await app.test("With the document of the refusal the Assistant replaces it, and the original is kept", { job: "save", way: "assistant" }, async () => {
    await file("second.docx", full);
    const { id } = await open("second.docx");
    await app.assistant("office.writer.append-plain-text", "From the Assistant");
    await assert.rejects(app.assistant("office.document.save"));
    const { keptOriginal } = await app.assistant("office.document.save", { onLoss: "replace", document: await document(id) });
    assert.equal(keptOriginal, at("second (original).docx"));
    assert.equal(await same("second (original).docx", full), true);
    assert.match(await text("second.docx"), /From the Assistant/u);
    await closeOwn();
  });

  await app.test("Text that runs off the paper is said, and stays in the file", { job: "read-state", way: "person" }, async () => {
    await open("wide.docx");
    const { cutText } = await app.until(async () => { const tab = await active(); return tab.cutText?.checked && tab; }, "The pages were not measured");
    assert.deepEqual([cutText.pages, cutText.characters > 0], [[1], true]);
    assert.match(await app.until(bar, "No bar says it"), /runs off the paper/u);
    await type(" end");
    await app.person([key("s")]);
    await app.until(async () => (await active())?.dirty === false, "The tab still counts as unsaved");
    assert.match(await text("wide.docx"), /hidden words here.*after end/u);
    await closeOwn();
  });

  await app.test("Closing the window with unsaved work asks, and Cancel keeps window and work", { job: "close-tab", way: "person" }, async () => {
    const { id } = await open("plain.docx");
    await type(" unsaved");
    const [window] = await app.windows();
    app.rpc("DesktopWindowRpc.performAction", { id: window.id, action: "close" }).catch(() => {});   // it answers after the question
    await answer("cancel");
    await app.person([rest(800)]);
    const now = await active();
    assert.deepEqual([(await app.windows()).length, now.id, now.dirty, await same("plain.docx", plain)], [1, id, true, true]);
  });
  await app.test("After a crash the unsaved work is back, the file is untouched, and saving puts it in", { job: "open-file", way: "reopen" }, async () => {
    await type(" work");
    await app.person([rest(7000)]);   // the copy is made a few seconds after the last change
    const mine = await processOf(steps => app.person(steps)), others = [await processOf(steps => app.steps("shell:panel", steps)), await processOf(steps => app.steps("desktop", steps))];
    assert.equal(others.includes(mine), false, `Office shares its process with the desktop; it can't be ended alone (${mine}: ${others})`);
    process.kill(mine, "SIGKILL");
    await app.until(async () => !(await pageProcesses()).has(mine), "The process is still there");
    app.target = null;
    for (const { id } of await app.windows()) await app.rpc("DesktopWindowRpc.performAction", { id, action: "close" }).catch(() => {});
    await app.until(async () => !(await app.windows()).length, "The window of the ended page did not close");
    await app.openFromLauncher();
    await ready();
    const tab = await app.until(async () => { const now = await active(); return now?.path === at("plain.docx") && now.view && now; }, "The document did not come back");
    assert.deepEqual([tab.recoveredWork, tab.dirty], ["stopped", true]);
    assert.match(await bar(), /unsaved work/u);
    assert.equal(await same("plain.docx", plain), true);
    await app.person([key("s")]);
    await app.until(async () => (await active())?.dirty === false, "The tab still counts as unsaved");
    assert.equal(await text("plain.docx"), "Keep me unsaved work");
  });
  await app.test("Don't Save closes the window, the file stays, and the work does not come back", { job: "close-tab", way: "reopen" }, async () => {
    const before = await readFile(at("plain.docx"));
    await open("plain.docx");
    await type(" thrown away");
    await app.person([rest(5000)]);
    const [window] = await app.windows();
    app.rpc("DesktopWindowRpc.performAction", { id: window.id, action: "close" }).catch(() => {});
    await answer("discard");
    await app.until(async () => !(await app.windows()).length, "The window did not close");
    app.target = null;
    assert.equal(await same("plain.docx", before), true);
    await app.openFromLauncher();
    await ready();
    await open("plain.docx");
    const tab = await active();
    assert.deepEqual([tab.recoveredWork, tab.dirty, (await app.assistant("office.writer.read")).text], [null, false, "Keep me unsaved work"]);
    await closeOwn();
  });
} finally {
  if (app.target) await closeOwn().catch(() => {});
  await app.finish();
}
