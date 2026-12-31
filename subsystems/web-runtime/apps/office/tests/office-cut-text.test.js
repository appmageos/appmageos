import test from "node:test";
import assert from "node:assert/strict";
import { WriterCutText, charactersOutside } from "../src/client/components/writer/WriterCutText.js";
import { createOfficeFixture } from "./office-fixture.mjs";

// Text outside the paper is measured on the painted pages and said. The pages here are only boxes with a place; the real
// editor and real documents are in browser/editors/cut.mjs.

const box = (left, top, width, height) => ({ left, top, width, height, right: left + width, bottom: top + height });
const run = (text, place, cell = null) => ({ textContent: text, parentElement: null, getBoundingClientRect: () => place, closest: () => cell && { getBoundingClientRect: () => cell } });
const sheet = (runs, number = 1, place = box(100, 100, 800, 1000)) => ({ dataset: { pageNumber: String(number) }, getBoundingClientRect: () => place, querySelectorAll: () => runs });

test("characters outside the paper are counted: below it, beside it, and the part of a line that runs over the edge", () => {
  const count = (...runs) => charactersOutside(sheet(runs));
  assert.equal(count(run("inside", box(200, 200, 100, 20)), run("at the edge", box(800, 1080, 100, 20))), 0);
  assert.equal(count(run("below", box(200, 1100, 100, 20)), run("behind", box(950, 200, 100, 20)), run("  before ", box(0, 200, 90, 20))), 17);
  assert.equal(count(run("0123456789", box(850, 200, 100, 20))), 5, "half of the line is on the paper");
  assert.equal(count(run("", box(950, 200, 100, 20))), 0);
});

test("what a row with an exact height hides is the file's own wish, and a hidden page is not measured", () => {
  assert.equal(charactersOutside(sheet([run("hidden", box(200, 1200, 100, 20), box(200, 1000, 300, 50))])), 0);
  assert.equal(charactersOutside(sheet([run("cut", box(200, 1200, 100, 20), box(200, 1000, 300, 400))])), 3);
  assert.equal(charactersOutside(sheet([run("text", box(0, 0, 0, 0))], 1, box(0, 0, 0, 0))), null);
});

/** Writer's watch over these pages; `drawn` is the editor's own record of a long document. */
function watch(t, pages, drawn) {
  const { MutationObserver, ResizeObserver } = globalThis;
  globalThis.MutationObserver = class { observe() {} takeRecords() {} disconnect() {} };
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
  t.after(() => Object.assign(globalThis, { MutationObserver, ResizeObserver }));
  const told = [], painted = [], holder = { querySelectorAll: () => pages, __pageRenderState: drawn };
  const cut = new WriterCutText({ root: { querySelector: () => holder }, told: () => told.push(cut.answer), log: { warn() {} },
    paintPage: (page, map) => { painted.push(page.dataset.pageNumber); map.get(page).rendered = true; }, clearPage: (page, map) => { map.get(page).rendered = false; } });
  t.after(() => cut.stop());
  return { cut, told, painted };
}

test("pages that are not on screen are painted for the measurement, emptied again, and measured once", async t => {
  const pages = [1, 2, 3].map(number => sheet(number === 3 ? [run("cut", box(950, 200, 100, 20))] : [], number));
  const drawn = { totalPages: 3, currentOptions: {}, pageDataMap: new Map(pages.map((page, index) => [page, { rendered: index === 0 }])), pageStates: pages.map((_page, index) => ({ fingerprint: `n:${index + 1}|table:7,10,20,ps:${100 + index},pe:${200 + index}` })) };
  const { cut, told, painted } = watch(t, pages, drawn);
  assert.equal(cut.result.checked, false, "before the first measurement nothing is claimed");
  await cut.measure();
  assert.deepEqual(told, [{ checked: true, pages: [3], characters: 3 }]);
  assert.deepEqual([painted, [...drawn.pageDataMap.values()].map(({ rendered }) => rendered)], [["2", "3"], [true, false, false]]);
  for (const state of drawn.pageStates) state.fingerprint = state.fingerprint.replace(/(ps|pe):(\d+)/gu, (_all, name, at) => `${name}:${Number(at) + 5}`);   // five letters typed on page 1
  await cut.measure();
  assert.deepEqual([painted.length, told.length], [2, 1], "the same pages moved only in the text, and the answer is the same");
  drawn.pageStates[2].fingerprint = "n:3|table:7,0,20,ps:102,pe:208";
  await cut.measure();
  assert.deepEqual(painted, ["2", "3", "3"]);
});

test("from a change until the next measurement nothing is claimed, and the last answer stays for the bar", async t => {
  const pages = [sheet([run("cut", box(950, 200, 100, 20))])], { cut, told } = watch(t, pages);
  await cut.measure();
  assert.deepEqual(cut.answer, { checked: true, pages: [1], characters: 3 });
  cut.later(); cut.later();
  assert.deepEqual([cut.answer, cut.result.pages], [{ checked: false, pages: [], characters: 0 }, [1]]);
  await cut.measure();
  assert.deepEqual(told.map(({ checked }) => checked), [true, false, true], "the state is told once for the wait and once for the answer");
  cut.later();
  pages[0] = sheet([]);
  assert.equal(cut.answer.checked, false);
  await cut.measure();
  assert.deepEqual(cut.answer, { checked: true, pages: [], characters: 0 });
});

test("a measurement that fails, or of a hidden tab, claims nothing", async t => {
  const pages = [sheet([])], { cut, told } = watch(t, pages);
  await cut.measure();
  pages[0] = sheet([], 1, box(0, 0, 0, 0));
  await cut.measure();
  pages[0] = { querySelectorAll() { throw new Error("gone"); }, getBoundingClientRect: () => box(0, 0, 1, 1), dataset: {} };
  await cut.measure();
  assert.deepEqual(told.map(({ checked }) => checked), [true, false]);
});

function office(t, cutText) {
  const app = createOfficeFixture(t), get = { id: "org.libreoffice.LibreOffice", name: "LibreOffice", provider: "flatpak", tab: "catalog/x" };
  const tab = { id: "t", docType: "writer", title: "plan.docx", path: "/home/p/plan.docx" }, adapter = { cutText, get lastCutText() { return this.last || this.cutText; }, destroy() {} };
  Object.assign(app, { documentTabs: [tab], activeTabId: "t", tabAdapters: new Map([["t", adapter]]), rpc: async () => ({ apps: [], suggestedApp: get }), t: (text, values = {}) => text.replace(/\{(\w+)\}/gu, (_, key) => values[key] ?? ""),
    changeBar: { shown: null, show(message, actions) { this.shown = { message, actions }; }, hide() { this.shown = null; } } });
  Object.defineProperty(app, "currentTab", { configurable: true, value: tab });
  return { app, tab, adapter, get };
}

test("the bar says the page and offers the other app; the Assistant reads the same; OK closes it", async t => {
  const { app, adapter, get } = office(t, { checked: true, pages: [5], characters: 40 });
  await app.documentCutText(adapter);
  assert.match(app.changeBar.shown.message, /^On page 5 of “plan\.docx”, some text runs off the paper\. .*in print\. LibreOffice may show all of it\./u);
  assert.deepEqual(app.changeBar.shown.actions.map(({ label }) => label), ["Get LibreOffice", "OK"]);
  const { tab: _tab, ...inAppCenter } = get;
  assert.deepEqual(app.officeState().activeTab.cutText, { checked: true, pages: [5], pageCount: 1, characters: 40, openIn: null, inAppCenter });
  app.changeBar.shown.actions.at(-1).run();
  assert.equal(app.changeBar.shown, null);
  adapter.cutText = { checked: true, pages: [5, 6], characters: 50 };
  await app.documentCutText(adapter);
  assert.equal(app.changeBar.shown, null, "it does not come back while the person works");
  assert.equal(app.officeState().activeTab.cutText.pageCount, 2);
});

test("many pages are named in short, and a loss is said in the same bar", async t => {
  const { app, tab, adapter } = office(t, { checked: true, pages: [5, 14, 19, 20, 21, 22], characters: 900 });
  tab.losses = [{ kind: "tables", count: 1 }];
  await app.documentCutText(adapter);
  assert.match(app.changeBar.shown.message, /^On 6 pages of “plan\.docx” \(5, 14, 19, 20, 21…\), some text runs off the paper\. .*A saved file would lose: .*LibreOffice keeps more\./u);
  app._forgetLosses(tab);   // saved: the loss is settled, the text outside the paper is not
  app._refreshChangeBar();
  assert.match(app.changeBar.shown.message, /^On 6 pages .*LibreOffice may show all of it/u);
});

test("while a change waits for its measurement the Assistant reads \"not known\" and the bar stays untouched", async t => {
  const { app, adapter } = office(t, { checked: true, pages: [5], characters: 40 });
  await app.documentCutText(adapter);
  const { shown } = app.changeBar;
  adapter.last = adapter.cutText;
  adapter.cutText = { checked: false, pages: [], characters: 0 };
  await app.documentCutText(adapter, { same: true });
  assert.equal(app.changeBar.shown, shown);
  app._refreshChangeBar();   // for another reason
  assert.match(app.changeBar.shown.message, /^On page 5 of/u);
  assert.deepEqual([app.officeState().activeTab.cutText.checked, app.officeState().activeTab.cutText.pageCount], [false, 0]);
});

test("not measured is told as not measured, and nothing is said in the bar", async t => {
  const { app, adapter } = office(t, { checked: false, pages: [], characters: 0 });
  await app.documentCutText(adapter);
  assert.equal(app.changeBar.shown, null);
  assert.equal(app.officeState().activeTab.cutText.checked, false);
});
