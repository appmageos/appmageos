// Highlights, drawings and notes in real PDF files of other programs: made by mouse and by command, saved, and read again.
// Usage: node pdf.mjs <page address> <devtools address> <folder for files>
import assert from "node:assert/strict";
import { copyFile, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { openPage, startOffice } from "./page.mjs";

const [page, devtools, folder] = process.argv.slice(2);
const { send, evaluate, key, type, close } = await openPage(page, devtools);
let failed = 0;
const expect = (name, actual, expected) => { try { assert.deepEqual(actual, expected); console.log(`ok   ${name}`); } catch (error) { failed += 1; console.log(`FAIL ${name}: ${error.message.slice(0, 700)}`); } };
const at = name => path.join(folder, name);
const mouse = (kind, [x, y]) => send("Input.dispatchMouseEvent", { type: kind, x, y, button: "left", buttons: kind === "mouseReleased" ? 0 : 1, clickCount: 1 });
const drag = async points => { await mouse("mousePressed", points[0]); for (const point of points.slice(1)) await mouse("mouseMoved", point); await new Promise(resolve => setTimeout(resolve, 300)); await mouse("mouseMoved", points.at(-1)); await mouse("mouseReleased", points.at(-1)); };
const click = async point => { await mouse("mousePressed", point); await mouse("mouseReleased", point); };

/** Runs in the page: opens a file and gives short ways to look at it. */
const show = async file => {
  window.said = [];
  app._alert = async text => { said.push(text); };
  app.showDialog = async (kind, text) => { said.push(text); return "cancel"; };
  await app.loadFile(file);
  const tab = window.tab = app.currentTab;
  await until(() => tab.unopened || app.tabAdapters.get(tab.id)?.marks);
  if (tab.unopened) return document.querySelector(".oof-unopened")?.textContent;
  const pdf = window.pdf = app.tabAdapters.get(tab.id);
  await until(() => pdf.renderedPages.size && !pdf.pageRenderTasks.size);
  await pdf.fitPage();
  await until(() => pdf.renderedPages.size && !pdf.pageRenderTasks.size);
  await sleep(400);
  window.sheet = number => pdf.canvasWrapper.querySelector(`[data-page-number="${number}"]`);
  window.told = async () => (await pdf.listMarks()).map(({ page, kind, text, author }) => [page, kind, text, author]);
  window.colorsAt = (number, [x, y]) => { const canvas = sheet(number).querySelector(".oof-pdf-page-canvas"), box = canvas.getBoundingClientRect(); return [...canvas.getContext("2d").getImageData((x - box.left) * canvas.width / box.width, (y - box.top) * canvas.height / box.height, 1, 1).data.slice(0, 3)]; };
  return told();
};
/** Where words stand on the screen: [left, top, right, bottom]. */
const wordsAt = (words, number) => evaluate(async (words, number) => {
  const [{ quads: [quad] }] = await pdf._places(words, number), box = sheet(number).getBoundingClientRect(), { viewport } = pdf.markTools.views.get(number);
  const [ax, ay] = viewport.convertToViewportPoint(quad[0], quad[1]), [bx, by] = viewport.convertToViewportPoint(quad[6], quad[7]);
  return [box.left + Math.min(ax, bx), box.top + Math.min(ay, by), box.left + Math.max(ax, bx), box.top + Math.max(ay, by)];
}, words, number);
const settled = () => evaluate(async () => { await sleep(150); await until(() => !pdf.pageRenderTasks.size); await sleep(150); });

try {
  await evaluate(startOffice);
  const file = at("notes.pdf"), before = await readFile(at("agreement.pdf"));
  await copyFile(at("agreement.pdf"), file);
  const theirs = [1, "note", "Is this with heating?", (await evaluate(show, file))[0]?.[3]];
  expect("a note another program made is there", [await evaluate(() => told()), theirs[3]?.startsWith("Reviewer")], [[theirs], true]);
  expect("only opening changes nothing", await evaluate(() => [tab.dirty, tab.saveAsOnly]), [false, null]);

  // ── by mouse ──
  let [left, top, right, bottom] = await wordsAt("950 euros a month", 1);
  await evaluate(() => { pdf.setAnnotationMode("highlight"); });
  await drag([[left + 1, (top + bottom) / 2], [(left + right) / 2, (top + bottom) / 2], [right - 1, (top + bottom) / 2]]);
  await settled();
  expect("dragging over words highlights them", (await evaluate(() => told())).at(-1), [1, "highlight", "950 euros a month", "Sample Person"]);
  // letters are not equally wide: the drag ends inside "month", and only whole words asked for are marked
  expect("the highlight ends where the words end", await evaluate(async () => { const { pieces, text } = await pdf.markTools.text(1), at = text.indexOf("950"), piece = pieces.find(item => item.start <= at && at < item.start + item.length); const mark = (await pdf.listMarks()).at(-1); const wide = piece.stopAt(at - piece.start + 1) - piece.stopAt(at - piece.start); return [Math.abs(mark.rect[0] - piece.x - piece.stopAt(at - piece.start)) < 0.5, Math.round(wide * 10) / 10]; }), [true, 6]);
  const yellow = await evaluate(point => colorsAt(1, point), [left + 2, top + 1.5]);
  expect("the highlight is on the page", yellow[0] > 200 && yellow[2] < 170, true);
  await evaluate(() => { pdf.setAnnotationMode("none"); pdf.setAnnotationMode("draw"); });
  const box = await evaluate(() => { const { left, top, width, height } = sheet(1).getBoundingClientRect(); return { left, top, width, height }; });
  const spot = (x, y) => [box.left + box.width * x, box.top + box.height * y];
  await drag([spot(0.3, 0.5), spot(0.4, 0.55), spot(0.5, 0.5)]);
  await settled();
  expect("a drawing", (await evaluate(() => told())).at(-1), [1, "drawing", "", "Sample Person"]);
  await evaluate(() => { pdf.setAnnotationMode("none"); pdf.setAnnotationMode("note"); });
  await click(spot(0.6, 0.6));
  await evaluate(() => sleep(200));
  await type("ask");
  await evaluate(() => { const box = document.activeElement; box.value += " · விலை?"; box.dispatchEvent(new Event("input", { bubbles: true })); });
  expect("words still in the card count as unsaved", await evaluate(() => app.unsavedWork().length), 1);
  await click(spot(0.2, 0.9));
  await settled();
  expect("a note is written on the page", (await evaluate(() => told())).at(-1), [1, "note", "ask · விலை?", "Sample Person"]);
  expect("two notes have a pin", await evaluate(() => sheet(1).querySelectorAll(".oof-pdf-note-pin").length), 2);
  expect("undo and redo go mark by mark", await evaluate(async () => { const counts = []; for (const step of ["undo", "undo", "redo", "redo"]) { pdf[step](); counts.push((await told()).length); } return counts; }), [3, 2, 3, 4]);
  await evaluate(async () => { pdf.markTools.openCard(1, { point: [100, 100] }); });
  await key("Escape");
  expect("a note without words is none", (await evaluate(() => told())).length, 4);

  // ── by command ──
  const commanded = await evaluate(async () => {
    const found = await app.highlightPdf({ text: "NOTICE  period" }), note = await app.notePdf({ text: "Too short", near: "three months" });
    const errors = []; for (const run of [() => app.highlightPdf({ text: "nowhere at all" }), () => app.notePdf({ text: "x", page: 9 })]) await run().catch(error => errors.push(error.code));
    return [found.result.marks.map(mark => [mark.page, mark.text]), note.result.marks.map(mark => [mark.page, mark.text]), errors];
  }).catch(error => String(error));
  expect("the Assistant's commands", commanded, [[[2, "notice period"]], [[2, "Too short"]], ["PDF_TEXT_NOT_FOUND", "PDF_PAGE_MISSING"]]);

  // ── saved ──
  expect("saved in its own file", await evaluate(async () => [await app.saveFile(tab), tab.dirty, said]), [true, false, []]);
  const saved = await readFile(file);
  expect("the file's own bytes are all still there", saved.subarray(0, before.length).equals(before) && saved.length > before.length, true);
  const six = await evaluate(() => told());
  const again = async name => { await evaluate(async () => { await app.closeTab(tab.id); }); return evaluate(show, at(name)); };
  const sorted = list => [...list].sort((a, b) => String(a).localeCompare(String(b)));
  const words = list => sorted(list.map(([number, kind, text, author]) => [number, kind, text, author]));
  const reopened = await again("notes.pdf");
  expect("opened again, every mark is there", words(reopened), words(six));
  expect("a mark of the file is changed and another deleted, saved again", await evaluate(async () => {
    const all = await pdf.listMarks();
    pdf.marks.setText(all.find(mark => mark.text.startsWith("Is this")), "With heating: yes");
    pdf.marks.remove([all.find(mark => mark.kind === "drawing")]);
    return [await app.saveFile(tab), tab.dirty];
  }), [true, false]);
  expect("both are in the file", words(await again("notes.pdf")), words([...six.filter(([, kind, text]) => kind !== "drawing" && !text.startsWith("Is this")), [1, "note", "With heating: yes", theirs[3]]]));
  expect("undone after saving, and saved", await evaluate(async () => { await app.removePdfMarks({ ids: (await pdf.listMarks()).map(({ id }) => id) }); const none = (await told()).length; pdf.undo(); return [none, (await told()).length, await app.saveFile(tab)]; }), [0, 5, true]);

  // ── a page that is turned, and one in a protected file that allows notes ──
  for (const name of ["agreement-turned.pdf", "agreement-notes-allowed.pdf"]) {
    await again(name);
    [left, top, right, bottom] = await wordsAt("950 euros a month", 1);
    await evaluate(() => { pdf.setAnnotationMode("highlight"); });
    const tall = bottom - top > right - left, middle = tall ? (left + right) / 2 : (top + bottom) / 2;
    await drag(tall ? [[middle, top + 1], [middle, bottom - 1]] : [[left + 1, middle], [right - 1, middle]]);
    await settled();
    expect(`${name}: highlighted by mouse and saved`, [(await evaluate(() => told())).at(-1)?.slice(0, 3), await evaluate(() => app.saveFile(tab))], [[1, "highlight", "950 euros a month"], true]);
    expect(`${name}: there after opening again`, (await again(name)).some(([, kind, text]) => kind === "highlight" && text === "950 euros a month"), true);
  }

  // ── signed, protected, with a password, damaged ──
  const signed = await readFile(at("agreement-signed.pdf"));
  await again("agreement-signed.pdf");
  expect("a signed file is quiet until something changes", await evaluate(() => [tab.saveAsOnly, app.changeBar.element?.hidden ?? !app.container.textContent.includes("is signed")]), ["signed", true]);
  await evaluate(() => app.notePdf({ text: "For my copy", page: 1 }));
  expect("then it says that the marks go into a copy", await evaluate(() => app.container.textContent.includes("is signed. A change would break the signature")), true);
  expect("Save asks and does not touch it", [await evaluate(() => app.saveFile(tab)), (await readFile(at("agreement-signed.pdf"))).equals(signed)], [false, true]);
  const refused = await evaluate(() => app.saveDocument({}).then(() => null, error => error.code));
  expect("nor does the Assistant", refused, "DOCUMENT_SAVE_AS_ONLY");
  expect("the copy has the note", await evaluate(async file => { app.showFileSelectorDialog = async () => file; const done = await app._saveTabAs(tab); return [done, tab.path === file, tab.saveAsOnly, (await told()).some(mark => mark[2] === "For my copy")]; }, at("signed copy.pdf")), [true, true, null, true]);
  expect("the signed file is as it was", (await readFile(at("agreement-signed.pdf"))).equals(signed), true);

  await again("agreement-no-notes.pdf");
  expect("a protected file says that notes aren't allowed", await evaluate(async () => { pdf.setAnnotationMode("note"); const code = await app.notePdf({ text: "x" }).then(() => null, error => error.code); return [pdf.annotationMode, said.length, /doesn't allow highlights/.test(said[0]), code, tab.dirty]; }), ["none", 1, true, "PDF_PROTECTED", false]);
  expect("a password is said", (await again("agreement-password.pdf")).includes("protected with a password"), true);
  await writeFile(at("cut.pdf"), "%PDF-1.7\nnothing here");
  expect("a damaged file is said", (await again("cut.pdf")).includes("damaged"), true);

  // ── what an earlier version kept only in the app's storage ──
  await copyFile(at("agreement.pdf"), at("old notes.pdf"));
  await evaluate(file => { localStorage.setItem(`oof-pdf-data-${encodeURIComponent(file)}`, JSON.stringify({ rotation: 0, notes: [{ id: "a", page: 2, xPct: 0.5, yPct: 0.5, text: "from before" }] })); }, at("old notes.pdf"));
  expect("old notes come into the PDF, unsaved", [(await again("old notes.pdf")).at(-1)?.slice(0, 3), await evaluate(() => tab.dirty)], [[2, "note", "from before"], true]);
  expect("saved, they are in the file once", [await evaluate(() => app.saveFile(tab)), (await again("old notes.pdf")).filter(mark => mark[2] === "from before").length, await evaluate(() => tab.dirty)], [true, 1, false]);

  // ── failures ──
  const whole = await readFile(at("old notes.pdf"));
  expect("a failed save says so and keeps the marks and the file", await evaluate(async () => {
    await app.notePdf({ text: "not saved yet", page: 1 });
    const { write } = app.documentFiles; app.documentFiles.write = async () => { throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }); };
    const done = await app.saveFile(tab); app.documentFiles.write = write;
    return [done, tab.dirty, said.length, (await told()).some(mark => mark[2] === "not saved yet")];
  }), [false, true, 1, true]);
  expect("the file is as it was", (await readFile(at("old notes.pdf"))).equals(whole), true);
  expect("a copy that can't be read again is never written", await evaluate(async () => { const { pdf: engine } = pdf.marks, original = engine.saveDocument; engine.saveDocument = async () => new Uint8Array([1, 2, 3]); const done = await app.saveFile(tab); engine.saveDocument = original; return [done, tab.dirty]; }), [false, true]);
  expect("and still the file is as it was", (await stat(at("old notes.pdf"))).size, whole.length);
  await writeFile(at("old notes.pdf"), Buffer.concat([whole, Buffer.from("\n% changed elsewhere\n")]));
  expect("changed elsewhere meanwhile: asked, not overwritten", [await evaluate(() => app.saveFile(tab)), (await readFile(at("old notes.pdf"))).length], [false, whole.length + 21]);
} catch (error) { failed += 1; console.log(`FAIL ${error.stack}`); } finally { await close(); }
process.exit(failed ? 1 : 0);
