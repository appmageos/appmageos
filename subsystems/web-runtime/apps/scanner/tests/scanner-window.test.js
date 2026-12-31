// docs/usage.md: the window says what it does, what failed and where the scan is, in translated words.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { ScannerModel } from "../src/client/ScannerModel.js";
import { OsScannerApp, usualPaper } from "../src/client/components/OsScannerApp.js";
import { scannerComponent } from "./helpers/scanner-component-fixture.js";

const SCANNERS = [{ device: "airscan:e0:HP", vendor: "HP", model: "OfficeJet", type: "eSCL" }, { device: "genesys:1", vendor: "Canon", model: "LiDE", type: "flatbed" }];
const OFFERED = { modes: ["Color", "Gray"], resolutions: [100, 200], sources: [{ name: "Flatbed", feeder: false, bothSides: false }, { name: "ADF Duplex", feeder: true, bothSides: true }], pageSizes: true };
const PDF = { id: "d", kind: "pdf", path: "/home/ada/Pictures/Scans/Scan-1.pdf", fileBytes: 9, pages: [{ id: "p1" }, { id: "p2" }] };
const soon = () => new Promise(resolve => setImmediate(resolve));

function node(tag, className = "", text = "") {
  const made = { tag, className, textContent: text, children: [], dataset: {}, attributes: {}, style: {},
    append(...items) { made.children.push(...items); }, replaceChildren(...items) { made.children = items; },
    setAttribute(name, value) { made.attributes[name] = value; }, removeAttribute(name) { delete made[name]; }, addEventListener() {}, focus() {},
    querySelectorAll: () => [] };
  return made;
}
const all = root => [root, ...root.children.filter(item => typeof item === "object").flatMap(all)];
const words = root => all(root).flatMap(item => [item.textContent, item.attributes["aria-label"], ...item.children.filter(child => typeof child === "string")]).filter(Boolean).join(" | ");

function shown(state = {}) {
  const model = new ScannerModel({ scanners: SCANNERS, wait: soon, delegate: state.delegate });
  Object.assign(model, state.model);
  const bound = [], asked = [], translated = new Set();
  const app = Object.assign(Object.create(OsScannerApp.prototype), { model, root: node("main"), previews: new Map(), el: node, log: { info() {}, warn() {} }, releaseCommandBindings() {},
    bindCommand: (element, binding) => { element.binding = binding; bound.push(binding); }, rpc: async (...call) => { asked.push(call); return { mimeType: "image/webp", base64: "AA==" }; } });
  app.t = (key, values = {}) => { translated.add(key); return `«${key.replace(/\{(\w+)\}/gu, (_all, name) => values[name])}»`; };
  app.renderContent();
  return { app, model, bound, asked, translated, find: (tag, test = () => true) => all(app.root).filter(item => item.tag === tag && test(item)), text: () => words(app.root) };
}

test("searching, none found and a failed search are told apart, and no brand is named", () => {
  const searching = shown({ model: { scanners: [], searching: true } });
  assert.match(searching.text(), /Searching for scanners…/u);
  assert.doesNotMatch(searching.text(), /No scanner was found/u);
  const none = shown({ model: { scanners: [] } });
  assert.match(none.text(), /No scanner was found/u);
  assert.doesNotMatch(none.text(), /\bHP\b/u);
  assert.equal(none.bound[0].commandId, "scanner.refresh");
  assert.match(shown({ model: { scanners: [], lastRefreshError: "SCANNER_SILENT" } }).text(), /took too long/u);
  const failed = shown({ model: { scanners: [], lastRefreshError: "SCANNERS_UNREADABLE" } });
  assert.match(failed.text(), /search for scanners failed/u);
  assert.doesNotMatch(failed.text(), /No scanner was found/u);
});

test("scanners are chosen with the keyboard too, and every setting has a label", () => {
  const { find, app } = shown({ model: { options: OFFERED, source: "Flatbed", resolution: 200 } });
  const rows = find("button", item => item.attributes.role === "radio");
  assert.deepEqual(rows.map(row => row.attributes["aria-checked"]), ["true", "false"]);
  const chosen = []; app.selectScanner = async input => { chosen.push(input); };
  rows[1].onclick();
  assert.deepEqual(chosen, [{ device: "genesys:1" }]);
  const labels = find("label").map(label => [label.children[0].textContent, label.children[1].dataset.setting, label.children[1].children.map(option => option.textContent)]);
  assert.deepEqual(labels, [
    ["«Scan from»", "source", ["«Glass»", "«Document feeder, both sides»"]], ["«Save as»", "kind", ["«Pictures (PNG)»", "«Document (PDF)»"]],
    ["«Colors»", "mode", ["«Color»", "«Gray»"]], ["«Resolution»", "resolution", ["«100 dpi»", "«200 dpi»"]],
    ["«Page size»", "pageSize", ["«A4»", "«Letter»", "«Legal»", "«A5»", "«Whole scan area»"]]]);
});

test("a running scan has a page, a bar and Cancel; the bar moves without drawing the window again", () => {
  const { app, model, find, text, bound } = shown({ model: { scan: { id: "s", status: "scanning", page: 2, progress: 40, pagesAdded: 0 } } });
  assert.match(text(), /«Scanning page 2…»/u);
  const [bar] = find("progress");
  assert.equal(bar.value, 40);
  assert.ok(bound.some(item => item.commandId === "scanner.scan.cancel") && !bound.some(item => item.commandId === "scanner.document.scan"));
  model.scan = { ...model.scan, page: 3, progress: null };
  app.renderContent();
  assert.equal(find("progress")[0], bar);
  assert.equal("value" in bar, false, "a scanner that doesn't tell gets a bar without an amount");
  assert.match(text(), /«Scanning page 3…»/u);
});

test("the result shows its pages, where it is, Open and Show in Files; a PDF takes more pages and gives one back", async () => {
  const { app, asked, bound, text, find } = shown({ model: { document: PDF, scan: { id: "s", status: "done", pagesAdded: 1 } } });
  assert.match(text(), /«Saved to \/home\/ada\/Pictures\/Scans\/Scan-1\.pdf»/u);
  for (const id of ["scanner.document.open", "scanner.document.show-in-files", "scanner.document.new"]) assert.ok(bound.some(item => item.commandId === id), id);
  assert.deepEqual(bound.find(item => item.commandId === "scanner.document.scan").input({}), { addPage: true });
  assert.deepEqual(bound.filter(item => item.commandId === "scanner.page.remove").map(item => item.input({})), [{ pageId: "p1" }, { pageId: "p2" }]);
  await soon(); await soon();
  assert.equal(asked.filter(([method]) => method === "SystemRpc.getScannedPagePreview").length, 2, "each picture is asked for once");
  assert.deepEqual(find("img").map(item => item.alt), ["«Page 1»", "«Page 2»"]);
  bound.findLast(item => item.commandId === "scanner.document.open").onError(new Error("ENOENT: /home/ada"));
  assert.match(text(), /«The scan couldn't be opened\.»/u);
  assert.doesNotMatch(text(), /ENOENT/u);
  assert.ok(app);
});

test("a failed scan is told in words, with what was kept", () => {
  const { text } = shown({ model: { document: PDF, scan: { id: "s", status: "failed", code: "SCAN_FEEDER_JAMMED", pagesAdded: 2 } } });
  assert.match(text(), /Paper is stuck in the document feeder.*The pages scanned before that are saved/u);
  assert.match(shown({ model: { scan: { status: "failed", code: "EPIPE", pagesAdded: 0 } } }).text(), /The scan didn't finish/u);
});

test("pages that couldn't be saved can be saved again or dropped, and no scan is offered until then", async () => {
  const calls = [], UNSAVED = { scan: { id: "s", status: "failed", code: "SCAN_DISK_FULL", pagesAdded: 0 }, document: null, unsavedPages: 3 };
  const { model, text, bound } = shown({ delegate: { onGetScanState: async () => UNSAVED,
    onSavePages: async () => { calls.push("save"); if (calls.length === 1) throw Object.assign(new Error("full"), { code: "SCAN_DISK_FULL" }); return { scan: { status: "done", pagesAdded: 3 }, document: PDF }; },
    onDropPages: async () => { calls.push("drop"); return { scan: null, document: null }; } }, model: UNSAVED });
  assert.match(text(), /the disk is full.*Pages waiting to be saved: 3/u);
  assert.deepEqual(bound.map(item => item.commandId).filter(id => /pages|document/u.test(id)), ["scanner.pages.save", "scanner.pages.drop"]);
  await assert.rejects(model.saveAgain(), { code: "SCAN_DISK_FULL" });
  assert.equal(model.getState().unsavedPages, 3);
  assert.deepEqual(await model.saveAgain(), { saved: true, path: PDF.path, pages: 2 });
  model.unsavedPages = 1;
  assert.deepEqual([await model.dropPages(), calls.at(-1)], [{ dropped: true }, "drop"]);
});

test("the model waits for the scan's end, and a long one is said to be running, not finished or failed", async () => {
  const done = { scan: { id: "s", status: "done", page: 1, progress: 100, pagesAdded: 1 }, document: { ...PDF, pages: [{ id: "p1" }] } };
  const running = { scan: { id: "s", status: "scanning", page: 1, progress: 5, pagesAdded: 0 }, document: null };
  let left = 3, asked = null;
  const delegate = { onGetOptions: async () => OFFERED, onScanDocument: async request => { asked = request; return running; }, onGetScanState: async () => (left -= 1) > 0 ? running : done };
  const model = new ScannerModel({ scanners: SCANNERS, delegate, wait: ms => ms > 1000 ? new Promise(() => {}) : soon() });
  const result = await model.scanPage({ kind: "pdf" });
  assert.deepEqual([result.finished, result.path, left], [true, PDF.path, 0]);
  assert.deepEqual(asked, { device: "airscan:e0:HP", resolution: 200, mode: "Color", pageSize: "a4", kind: "pdf", source: "Flatbed" }, "300 dpi isn't offered: the nearest is taken");
  await model.scanPage({ addPage: true });
  assert.equal(asked.addTo, "d");

  left = Infinity;
  const slow = new ScannerModel({ scanners: SCANNERS, delegate, wait: ms => ms > 1000 ? soon() : new Promise(resolve => setTimeout(resolve, 5)) });
  const answer = await slow.scanPage();
  assert.deepEqual([answer.finished, answer.path, slow.isScanning], [false, undefined, true]);
  await assert.rejects(slow.scanPage(), { code: "SCAN_IN_PROGRESS" });
  left = 1; await slow.following;
  assert.equal(slow.getState().scan.status, "done", "it is followed to its end all the same");
  slow.destroy(); model.destroy();

  const failing = new ScannerModel({ scanners: SCANNERS, wait: ms => ms > 1000 ? new Promise(() => {}) : soon(), delegate: { ...delegate, onGetScanState: async () => { throw new Error("gone"); } } });
  await assert.rejects(failing.scanPage(), { code: "SCAN_STATE_UNKNOWN" });
});

test("a scanner that is slow to say what it can do doesn't hold up the command, and Cancel works then too", async () => {
  let tell; const asked = [];
  const model = new ScannerModel({ scanners: SCANNERS, wait: () => soon(), delegate: { onGetOptions: () => new Promise(resolve => { tell = resolve; }),
    onScanDocument: async request => { asked.push(request); return { scan: { id: "s", status: "done", pagesAdded: 1 }, document: PDF }; } } });
  const answer = await model.scanPage();
  assert.deepEqual([answer.finished, model.isScanning], [false, true]);
  assert.deepEqual(await model.cancelScan(), { cancelled: true });
  tell(OFFERED); await soon();
  assert.deepEqual([asked.length, model.getState().scan.status], [0, "cancelled"], "no scan begins afterwards");
});

test("a window opened during a scan shows and follows it", async () => {
  const states = [{ scan: { id: "s", status: "scanning", page: 4 }, document: null }, { scan: { id: "s", status: "done", pagesAdded: 1 }, document: PDF }];
  const model = new ScannerModel({ wait: soon, delegate: { onGetScanState: async () => states.length > 1 ? states.shift() : states[0] } });
  await model.catchUp();
  assert.equal(model.isScanning, true);
  await model.following;
  assert.equal(model.getState().document.path, PDF.path);
});

test("Cancel works while a scan's command still waits", async () => {
  const model = new ScannerModel({ scanners: SCANNERS, wait: ms => ms > 1000 ? new Promise(() => {}) : soon() });
  let state = { scan: { id: "s", status: "scanning", page: 1 }, document: null };
  model.delegate = { onScanDocument: async () => state, onGetScanState: async () => state, onCancelScan: async () => { state = { scan: { id: "s", status: "cancelled" }, document: null }; return { cancelled: true, ...state }; } };
  const contract = scannerComponent(model).applicationContract;
  const scan = contract.execute("scanner.document.scan", {});
  await soon();
  assert.equal((await contract.execute("scanner.scan.cancel", {})).result.cancelled, true);
  assert.deepEqual([(await scan).result.cancelled, (await scan).result.path], [true, undefined]);
});

test("the usual paper follows the region; every text is translated", async () => {
  assert.deepEqual(["en-US", "es-MX", "de-DE", "en-IN", "", undefined].map(usualPaper), ["letter", "letter", "a4", "a4", "a4", "a4"]);
  const source = await readFile(new URL("../src/client/components/OsScannerApp.js", import.meta.url), "utf8");
  const tables = source.slice(source.indexOf("const MODE_WORDS"), source.indexOf("const LETTER_COUNTRIES"));
  const keys = [...tables.matchAll(/(?:\w+|"[\w.-]+"): "([^"]+)"/gu)].map(match => match[1]);
  assert.ok(keys.length > 25);
  for (const language of ["es", "ar", "ta", "hi"]) {
    const texts = JSON.parse(await readFile(new URL(`../../system-ui-server/src/client/i18n/${language}.json`, import.meta.url), "utf8"));
    assert.deepEqual(keys.filter(key => !texts[key] && !["A4", "A5"].includes(key)), [], language);
  }
});

test("while a scan runs the scanner and the settings stay, for the Assistant as in the window", () => {
  const model = new ScannerModel({ scanners: SCANNERS });
  model.scan = { id: "s", status: "scanning", page: 1 };
  for (const change of [() => model.selectDevice("genesys:1"), () => model.setSettings({ mode: "Gray" })]) assert.throws(change, { code: "SCAN_IN_PROGRESS" });
  assert.deepEqual([model.selectedDevice, model.mode], ["airscan:e0:HP", "Color"]);
  model.scan = { id: "s", status: "done" };
  model.selectDevice("genesys:1");
  assert.equal(model.selectedDevice, "genesys:1");
});

test("a scan of another window is shown as running, not as this one's failure", async () => {
  let state = { scan: { id: "other", status: "scanning", page: 2 }, document: null };
  const model = new ScannerModel({ scanners: SCANNERS, wait: soon, delegate: { onGetScanState: async () => state, onScanDocument: async () => { throw Object.assign(new Error("busy"), { code: "SCAN_IN_PROGRESS" }); } } });
  await assert.rejects(model.runScan("airscan:e0:HP", false, {}), { code: "SCAN_IN_PROGRESS" });
  assert.deepEqual([model.scan.id, model.scan.status], ["other", "scanning"]);
  state = { scan: { id: "other", status: "done" }, document: PDF };
  await model.following;
  assert.deepEqual([model.scan.status, model.document.id], ["done", "d"]);
});

test("Files that doesn't open is no success", async () => {
  const app = scannerComponent(new ScannerModel());
  app.model.document = PDF;
  app.rpc = async () => ({ success: false });
  await assert.rejects(app.applicationContract.execute("scanner.document.show-in-files", {}), { code: "OPEN_FAILED" });
});

test("every job has a host check and a live check, and the live script knows it", async () => {
  const plan = JSON.parse(await readFile(new URL("./qualification.json", import.meta.url), "utf8"));
  const script = await readFile(new URL("../../../../../scripts/test/scanner-live-contract.mjs", import.meta.url), "utf8");
  const jobs = plan.operationInventory.jobs.map(job => job.id).sort(), of = kind => [...new Set(plan.qualification.checks.filter(check => check.kind === kind).flatMap(check => check.jobs))].sort();
  assert.deepEqual(of("host"), jobs);
  assert.deepEqual(of("live"), jobs);
  for (const job of jobs) assert.ok(script.includes(`"${job}"`), job);
});
