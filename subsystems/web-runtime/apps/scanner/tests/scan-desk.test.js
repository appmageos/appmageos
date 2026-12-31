// docs/usage.md: deadlines, progress, Cancel, feeder, several pages in one PDF, and what is kept when something fails.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { deflateSync, inflateSync } from "node:zlib";
import os from "node:os";
import path from "node:path";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { writeFileSync } from "node:fs";
import { ScanDesk, clearScanLeftovers, scanLeftoversCleared, scanTrouble } from "../../system-ui-server/src/server/helpers/scan-desk.js";
import { parseScanOptions, scanArguments } from "../../system-ui-server/src/server/helpers/scan-options.js";
import { readPicture } from "../../system-ui-server/src/server/helpers/image-pdf.js";

const u32 = value => { const bytes = Buffer.alloc(4); bytes.writeUInt32BE(value); return bytes; };
const chunk = (type, data) => Buffer.concat([u32(data.length), Buffer.from(type), data, u32(0)]);
const ROWS = Buffer.alloc(3 * 5, 0x0f);
/** 32 x 3 pixels, one bit each. */
const PNG = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", Buffer.concat([u32(32), u32(3), Buffer.from([1, 0, 0, 0, 0])])), chunk("IDAT", deflateSync(ROWS)), chunk("IEND", Buffer.alloc(0))]);
/** The parts of a JPEG that say its size: 850 x 1100, colour. */
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 17, 8, 4, 0x4c, 3, 0x52, 3, 1, 0x11, 0, 2, 0x11, 1, 3, 0x11, 1, 0xff, 0xd9]);

const OPTIONS = `All options specific to device \`fake:0':
  Standard:
    --resolution 100|200|300|600dpi [300]
        Sets the resolution of the scanned image.
    --mode Black & White|Gray|24bit Color[Fast] [24bit Color[Fast]]
    --source Flatbed|ADF|ADF Duplex [Flatbed]
    --brightness -50..50% (in steps of 1) [inactive]
  Geometry:
    -l 0..215.9mm [0]
    -t 0..297.18mm [0]
    -x 0..215.9mm [215.9]
    -y 0..297.18mm [297.18]
`;

/** A scanning tool that writes `pages` and then ends with `words`, or hangs until it is stopped. */
function fakeTool({ pages = 1, words = "", code = words ? 7 : 0, hang = false, deaf = false, page = null, before = async () => {} } = {}) {
  const runs = [];
  const start = (command, args) => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), signals: [] });
    const end = value => { child.stdout.end(); child.stderr.end(); setImmediate(() => child.emit("close", value)); };
    child.kill = signal => { child.signals.push(signal); if (!deaf || signal === "SIGKILL") end(2); };
    runs.push({ command, args, child });
    const pattern = args.find(item => item.startsWith("--batch=")).slice(8);
    (async () => {
      await before();
      for (let number = 1; number <= pages; number += 1) {
        const file = pattern.replace("%04d", String(number).padStart(4, "0"));
        child.stderr.write(`Scanning page ${number}\nProgress: 12.5%\rProgress: 50.0%\r`);
        await writeFile(file, page || (file.endsWith(".jpg") ? JPEG : PNG));
        child.stdout.write(`${file}\n`);
      }
      if (hang) { child.stderr.write(`Scanning page ${pages + 1}\nProgress: 25.0%\r`); return; }
      child.stderr.write(words);
      setTimeout(() => end(code), 5);
    })();
    return child;
  };
  return { start, runs };
}

async function desk(t, tool, more = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "scan-desk-")), folder = path.join(root, "Pictures", "Scans");
  t.after(async () => { await chmod(path.join(root, "Pictures"), 0o700).catch(() => {}); await rm(root, { recursive: true, force: true }); });
  const made = new ScanDesk({ folder, cache: path.join(root, "cache"), start: (...args) => tool.now.start(...args), run: (_command, _args, _options, done) => done(null, OPTIONS, ""), ...more });
  return { made, folder, root, files: async () => (await readdir(folder).catch(() => [])).sort() };
}
const REQUEST = { device: "fake:0", resolution: 100, mode: "Color", pageSize: "a5" };
const until = async check => { for (let tries = 0; tries < 400; tries += 1) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 5)); } assert.fail("never happened"); };

test("the settings are the scanner's own words", () => {
  const options = parseScanOptions(OPTIONS);
  assert.deepEqual(options, { modes: { Color: "24bit Color[Fast]", Gray: "Gray", Lineart: "Black & White" }, sources: ["Flatbed", "ADF", "ADF Duplex"], resolutions: [100, 200, 300, 600], area: { width: 215.9, height: 297.18, offset: true } });
  assert.deepEqual(scanArguments({ ...REQUEST, mode: "Lineart", source: "ADF", pageSize: "legal" }, options),
    ["--device-name=fake:0", "--source=ADF", "--mode=Black & White", "--resolution=100", "-l", "0", "-t", "0", "-x", "215.9", "-y", "297.18"], "a paper longer than the scanner is cut to what it reaches");
  assert.throws(() => scanArguments({ ...REQUEST, resolution: 150 }, options), { code: "SCAN_SETTING_UNSUPPORTED" });
  assert.throws(() => scanArguments({ ...REQUEST, source: "Tray 3" }, options), { code: "SCAN_SETTING_UNSUPPORTED" });
  assert.deepEqual(scanArguments(REQUEST, undefined), ["--device-name=fake:0", "--mode=Color", "--resolution=100"], "a scanner that didn't say what it has is asked for the usual");
  const range = parseScanOptions("    --resolution 75..600dpi (in steps of 1) [300]\n    --mode Color [Color]\n    -x 0..5100pel [5100]\n");
  assert.deepEqual([range.resolutions, range.area], [[75, 100, 150, 200, 300, 400, 600], null], "lengths that aren't millimetres are left alone");
});

test("no scanner, no answer and a failure are three things", async (t) => {
  const answer = {}; const { made } = await desk(t, {}, { run: (_c, _a, options, done) => { assert.ok(options.timeout > 10_000 && options.timeout < 30_000); done(answer.error || null, answer.out || "", answer.words || ""); } });
  assert.deepEqual(await made.scanners(), []);
  answer.out = "airscan:e0:A|HP|OfficeJet|eSCL\nv4l:/dev/video0|Cam|Cam|virtual device\n";
  assert.deepEqual((await made.scanners()).map(item => item.device), ["airscan:e0:A"]);
  answer.error = Object.assign(new Error("x"), { killed: true });
  await assert.rejects(made.scanners(), { code: "SCANNER_SILENT" });
  answer.error = Object.assign(new Error("x"), { code: 1 });
  await assert.rejects(made.scanners(), { code: "SCANNERS_UNREADABLE" });
  answer.words = "scanimage: open of device a failed: Device busy";
  await assert.rejects(made.scannerOptions("a"), { code: "SCANNER_BUSY" });
});

test("a picture is saved complete under a free name, and the state tells how far the scan is", async (t) => {
  const tool = { now: fakeTool({ hang: true, pages: 0 }) }, { made, files, folder } = await desk(t, tool);
  const begun = await made.open(REQUEST);
  assert.equal(begun.scan.status, "scanning");
  await until(() => made.state().scan.progress === 25);
  assert.throws(() => made.begin(REQUEST), { code: "SCAN_IN_PROGRESS" });
  assert.deepEqual(await made.cancel(), { cancelled: true });
  assert.deepEqual(tool.now.runs[0].child.signals, ["SIGINT"], "the scanner is asked to stop, not killed");
  assert.deepEqual([made.state().scan.status, await files()], ["cancelled", []]);
  tool.now = fakeTool();
  await made.open(REQUEST); const first = await made.finished();
  await made.open(REQUEST); const second = await made.finished();
  assert.equal(first.scan.status, "done");
  assert.notEqual(first.document.path, second.document.path);
  assert.deepEqual(await files(), [first.document.path, second.document.path].map(file => path.basename(file)).sort());
  assert.deepEqual(await readFile(path.join(folder, (await files())[0])), PNG);
  assert.ok(tool.now.runs[0].args.includes("--batch-count=1") && tool.now.runs[0].args.includes("--source=Flatbed"));
});

/** Every offset of the table points at its object, and the pictures are in the file as they were. */
async function readPdf(file) {
  const bytes = await readFile(file), text = bytes.toString("latin1");
  const table = Number(/startxref\n(\d+)\n%%EOF\n$/u.exec(text)[1]);
  const offsets = [...text.slice(table).matchAll(/^(\d{10}) 00000 n $/gmu)].map(match => Number(match[1]));
  offsets.forEach((offset, index) => assert.ok(text.startsWith(`${index + 1} 0 obj\n`, offset), `object ${index + 1}`));
  assert.equal(text.indexOf("xref\n0 "), table);
  return { count: Number(/\/Count (\d+)/u.exec(text)[1]), boxes: [...text.matchAll(/\/MediaBox \[0 0 ([\d.]+) ([\d.]+)\]/gu)].map(match => [match[1], match[2]]), bytes, text };
}

test("a feeder's pages and later ones become one PDF; a page can be taken out", async (t) => {
  const tool = { now: fakeTool({ pages: 3, words: "scanimage: sane_start: Document feeder out of documents\n" }) }, { made, files } = await desk(t, tool);
  await made.open({ ...REQUEST, kind: "pdf", source: "ADF Duplex" });
  let state = await made.finished();
  assert.deepEqual([state.scan.status, state.scan.pagesAdded, state.document.pages.length], ["done", 3, 3], "an empty feeder after the pages is the normal end");
  assert.ok(!tool.now.runs[0].args.some(item => item.startsWith("--batch-count")));
  tool.now = fakeTool();
  await made.open({ ...REQUEST, kind: "pdf", mode: "Lineart", addTo: state.document.id });
  state = await made.finished();
  assert.deepEqual(await files(), [path.basename(state.document.path)], "still the same file");
  const pdf = await readPdf(state.document.path);
  assert.equal(pdf.count, 4);
  assert.deepEqual(pdf.boxes[0], ["612.00", "792.00"], "850 x 1100 pixels at 100 dpi are a Letter page");
  assert.deepEqual(pdf.boxes[3], ["23.04", "2.16"]);
  assert.ok(pdf.bytes.includes(JPEG));
  const drawn = /\/Predictor 15 \/Colors 1 \/BitsPerComponent 1 \/Columns 32 >> \/Length (\d+) >>\nstream\n/u.exec(pdf.text);
  assert.deepEqual(inflateSync(pdf.bytes.subarray(drawn.index + drawn[0].length, drawn.index + drawn[0].length + Number(drawn[1]))), ROWS);
  state = await made.removePage({ documentId: state.document.id, pageId: state.document.pages[1].id });
  assert.deepEqual([state.document.pages.length, (await readPdf(state.document.path)).count], [3, 3]);
  await assert.rejects(made.removePage({ documentId: state.document.id, pageId: "other" }), { code: "SCAN_DOCUMENT_GONE" });
});

test("a PDF that was changed meanwhile is left alone", async (t) => {
  const tool = { now: fakeTool() }, { made, files } = await desk(t, tool);
  await made.open({ ...REQUEST, kind: "pdf" });
  const { document } = await made.finished();
  await writeFile(document.path, "signed by somebody");
  await made.open({ ...REQUEST, kind: "pdf", addTo: document.id });
  const state = await made.finished();
  assert.equal(await readFile(document.path, "utf8"), "signed by somebody");
  assert.notEqual(state.document.path, document.path);
  assert.deepEqual([(await readPdf(state.document.path)).count, (await files()).length], [2, 2]);
});

test("a feeder that jams keeps the pages before it, and the failure is told", async (t) => {
  const tool = { now: fakeTool({ pages: 2, words: "scanimage: sane_read: Document feeder jammed\n" }) }, { made } = await desk(t, tool);
  await made.open({ ...REQUEST, kind: "pdf", source: "ADF" });
  const { scan, document } = await made.finished();
  assert.deepEqual([scan.status, scan.code, scan.pagesAdded, (await readPdf(document.path)).count], ["failed", "SCAN_FEEDER_JAMMED", 2, 2]);
  tool.now = fakeTool({ pages: 0, words: "scanimage: sane_start: Document feeder out of documents\n" });
  await made.open({ ...REQUEST, kind: "pdf", source: "ADF" });
  const after = await made.finished();
  assert.deepEqual([after.scan.code, after.document.path], ["SCAN_FEEDER_EMPTY", document.path], "the document before stays at hand");
});

test("cancelling drops this scan's pages, not the earlier ones", async (t) => {
  const tool = { now: fakeTool() }, { made } = await desk(t, tool);
  await made.open({ ...REQUEST, kind: "pdf" });
  const { document } = await made.finished();
  tool.now = fakeTool({ pages: 2, hang: true });
  await made.open({ ...REQUEST, kind: "pdf", source: "ADF", addTo: document.id });
  await until(() => made.state().scan.progress === 25);
  await made.cancel();
  assert.deepEqual([made.state().scan.status, made.state().document.pages.length, (await readPdf(document.path)).count], ["cancelled", 1, 1]);
});

test("a scanner that falls silent ends the scan, with no file and no success", async (t) => {
  const tool = { now: fakeTool({ pages: 0, hang: true }) }, { made, files } = await desk(t, tool, { silentMs: 40 });
  await made.open(REQUEST);
  assert.deepEqual([(await made.finished()).scan.code, await files()], ["SCANNER_SILENT", []]);
});

test("a cut page, a full disk and a folder that can't be written are failures, and leave nothing half written", async (t) => {
  assert.throws(() => readPicture(PNG.subarray(0, PNG.length - 12)), { code: "PAGE_UNREADABLE" });
  assert.throws(() => readPicture(JPEG.subarray(0, JPEG.length - 2)), { code: "PAGE_UNREADABLE" });
  const tool = { now: fakeTool({ page: JPEG.subarray(0, 20) }) }, { made, files, root, folder } = await desk(t, tool);
  await made.open({ ...REQUEST, kind: "pdf" });
  assert.deepEqual([(await made.finished()).scan.code, await files()], ["PAGE_UNREADABLE", []]);
  assert.equal(scanTrouble("scanimage: fwrite: No space left on device"), "SCAN_DISK_FULL");
  tool.now = fakeTool();
  made.publish = async () => { throw Object.assign(new Error("full"), { code: "ENOSPC" }); };
  await made.open(REQUEST);
  assert.deepEqual([(await made.finished()).scan.code, made.state().document, made.state().unsavedPages], ["SCAN_DISK_FULL", null, 1]);
  await assert.rejects(made.open(REQUEST), { code: "SCAN_PAGES_UNSAVED" }, "a new scan doesn't drop them silently");
  await assert.rejects(made.saveAgain(), { code: "SCAN_DISK_FULL" });
  delete made.publish;
  const saved = await made.saveAgain();
  assert.deepEqual([saved.scan.status, saved.unsavedPages, await readFile(saved.document.path)], ["done", undefined, PNG]);
  await rm(path.join(root, "Pictures"), { recursive: true });
  await writeFile(path.join(root, "Pictures"), "a file where the folder should be");
  await made.open(REQUEST);
  assert.equal((await made.finished()).scan.code, "SCAN_NOT_SAVED");
  await assert.rejects(made.close(), { code: "SCAN_PAGES_UNSAVED" });
  await assert.rejects(made.close({ drop: true }), { code: "SCAN_PAGES_UNSAVED" }, "finishing a document never gives up pages");
  assert.equal((await made.dropUnsaved()).unsavedPages, undefined);
  await rm(path.join(root, "Pictures")); await mkdir(folder, { recursive: true });
  await made.open(REQUEST);
  assert.equal((await made.finished()).scan.status, "done", "and the next scan works");
  assert.ok((await files()).every(name => !name.includes("partial")));
});

test("the scan is in the list of background tasks, and is cancelled from there", async (t) => {
  const tasks = { made: [], createTask(type, _message, options) { const task = { type, status: "pending", ...options }; this.made.push(task); return task; }, updateTask(task, changes) { Object.assign(task, changes); } };
  const tool = { now: fakeTool({ pages: 0, hang: true }) }, { made } = await desk(t, tool, { tasks });
  await made.open(REQUEST);
  await until(() => tasks.made[0]?.progress === 25);
  await tasks.made[0].onCancel();
  assert.deepEqual([tasks.made[0].type, tasks.made[0].status], ["scan-document", "cancelled"]);
  tool.now = fakeTool({ pages: 0, words: "scanimage: open of device fake:0 failed: Invalid argument" });
  await made.open(REQUEST); await made.finished();
  assert.deepEqual([tasks.made[1].status, /scanimage/u.test(tasks.made[1].error)], ["failed", false]);
});

test("a PDF that is changed while its pages are being written again is left alone", async (t) => {
  const tool = { now: fakeTool() }, { made, files } = await desk(t, tool);
  await made.open({ ...REQUEST, kind: "pdf" });
  const { document } = await made.finished();
  const publish = made.publish.bind(made);
  made.publish = (write, ...rest) => publish(async temporary => { await write(temporary); await writeFile(document.path, "signed by somebody"); }, ...rest);
  await made.open({ ...REQUEST, kind: "pdf", addTo: document.id });
  const state = await made.finished();
  assert.equal(await readFile(document.path, "utf8"), "signed by somebody");
  assert.deepEqual([(await readPdf(state.document.path)).count, (await files()).length], [2, 2]);
});

test("a change that keeps the size and the time of the file is seen", async (t) => {
  const tool = { now: fakeTool() }, { made } = await desk(t, tool);
  await made.open({ ...REQUEST, kind: "pdf" });
  const { document } = await made.finished();
  const { atime, mtime, size } = await stat(document.path);
  await writeFile(document.path, "x".repeat(size));
  await utimes(document.path, atime, mtime);
  await made.open({ ...REQUEST, kind: "pdf", addTo: document.id });
  assert.notEqual((await made.finished()).document.path, document.path);
});

test("pages and unfinished files of an ended session are gone after a start; saved scans stay", async (t) => {
  const { root, folder, files } = await desk(t, {}), cache = path.join(root, "cache");
  await mkdir(path.join(cache, "old"), { recursive: true }); await mkdir(folder, { recursive: true });
  await writeFile(path.join(cache, "old", "page-0001.jpg"), JPEG);
  await writeFile(path.join(folder, ".scan-01234567-89ab-cdef-0123-456789abcdef.partial"), "half");
  await writeFile(path.join(folder, "Scan-1.pdf"), "saved");
  await clearScanLeftovers({ folder, cache });
  assert.deepEqual([await readdir(cache).catch(error => error.code), await files()], ["ENOENT", ["Scan-1.pdf"]]);
  // A service that is started a second time doesn't take the pages at hand; a folder that can't be read stops nothing.
  await scanLeftoversCleared({ folder: null, cache });
  await mkdir(cache); await scanLeftoversCleared({ folder, cache });
  assert.deepEqual(await readdir(cache), []);
  const told = [];
  await clearScanLeftovers({ folder: path.join(folder, "Scan-1.pdf"), cache, log: { warn: (_words, { codes }) => told.push(...codes) } });
  assert.deepEqual([await readdir(cache).catch(error => error.code), told], ["ENOENT", ["ENOTDIR"]]);
});

test("dropping pages that can't be saved leaves the PDF at hand", async (t) => {
  const tool = { now: fakeTool() }, { made, root } = await desk(t, tool);
  await made.open({ ...REQUEST, kind: "pdf" });
  const { document } = await made.finished();
  made.publish = async () => { throw Object.assign(new Error("full"), { code: "ENOSPC" }); };
  await made.open({ ...REQUEST, kind: "pdf", addTo: document.id }); await made.finished();
  const { scan, unsavedPages, document: after } = await made.dropUnsaved();
  assert.deepEqual([scan, unsavedPages, after.id], [null, undefined, document.id]);
  assert.deepEqual(await readdir(path.join(root, "cache")), [document.id]);
  delete made.publish;
  await made.open({ ...REQUEST, kind: "pdf", addTo: document.id });
  assert.equal((await made.finished()).document.pages.length, 2);
});

test("the Assistant's method for giving up pages is as grave as the command", async () => {
  const { sources } = JSON.parse(await readFile(new URL("../../../../../project/agent-contracts/generated/catalogue.json", import.meta.url), "utf8"));
  const find = (value, id) => value && typeof value === "object" ? (value.id === id && value.risk ? value.risk : Object.values(value).map(item => find(item, id)).find(Boolean)) : null;
  const risk = id => find(sources, id);
  assert.deepEqual([risk("scanner.pages.drop"), risk("SystemRpc.dropScannedPages")], ["destructive", "destructive"]);
});

test("one cut page doesn't throw away the pages before it", async (t) => {
  const tool = fakeTool({ pages: 3 }), { made } = await desk(t, { now: { start: (...args) => {
    const child = tool.start(...args), pattern = args[1].find(item => item.startsWith("--batch=")).slice(8);
    child.stdout.on("data", () => writeFileSync(pattern.replace("%04d", "0003"), JPEG.subarray(0, 20)));
    return child;
  } } });
  await made.open({ ...REQUEST, kind: "pdf", source: "ADF" });
  const { scan, document } = await made.finished();
  assert.deepEqual([scan.status, scan.code, scan.pagesAdded, (await readPdf(document.path)).count], ["failed", "PAGE_UNREADABLE", 2, 2]);
});

test("a folder without hard links gets the scans too, each under its own name", async (t) => {
  const tool = { now: fakeTool() }, { made, files } = await desk(t, tool);
  made.noLinks = true;
  await made.open(REQUEST); await made.finished();
  await made.open(REQUEST); const { document } = await made.finished();
  assert.deepEqual([(await files()).length, await readFile(document.path)], [2, PNG]);
});

test("Cancel while the scanner is still asked what it can do", async (t) => {
  const tool = { now: fakeTool() }, killed = [];
  const { made } = await desk(t, tool, { run: () => ({ kill: signal => killed.push(signal) }) });
  const opening = made.open(REQUEST);
  await assert.rejects(made.open(REQUEST), { code: "SCAN_IN_PROGRESS" });
  assert.deepEqual(await made.cancel(), { cancelled: true });
  assert.equal((await opening).scan.status, "cancelled");
  assert.deepEqual([tool.now.runs.length, killed], [0, ["SIGINT"]], "no scan starts afterwards");
});
