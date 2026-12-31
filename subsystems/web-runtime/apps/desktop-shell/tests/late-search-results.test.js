// What a search box shows while sources are still searching, and what Enter opens. A slower source's results must reach the
// list without moving what the person is choosing; "No matches found" is said only when every source has answered.
import test from "node:test";
import assert from "node:assert/strict";
import { OsAppLauncher } from "../src/client/components/overlays/OsAppLauncher.js";
import OmniSearchService from "../../system-ui-server/src/server/services/OmniSearchService.js";
import { OmniSearchProvider } from "../../system-ui-server/src/server/search/OmniSearchProvider.js";
import { OmniSearchRegistry } from "../../system-ui-server/src/server/search/OmniSearchRegistry.js";
import { OsDesktopCanvas } from "../src/client/components/desktop/OsDesktopCanvas.js";
import { ListPointer } from "../src/client/SearchRun.js";

const log = { info() {}, warn() {}, error() {}, debug() {} };
const t = (key, values = {}) => key.replace(/\{(\w+)\}/gu, (_m, name) => values[name]);
const clip = (n) => ({ id: `clipboard:${n}`, title: `clip ${n}`, rank: 320 - n });
const app = { id: "apps:org.appmage.Files", title: "Files", rank: 1120, opens: true };
const fields = (it, extra) => { for (const [name, value] of Object.entries(extra)) Object.defineProperty(it, name, { value, writable: true, configurable: true }); return it; };
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Just enough of a page. */
function element() {
  const listeners = {};
  return { style: {}, value: "", textContent: "", innerHTML: "", dataset: {}, classList: { add() {}, remove() {} }, listeners, contains: () => false, focus() {}, blur() {}, closest: () => null, querySelectorAll: () => [],
    setAttribute() {}, replaceChildren(...parts) { this.innerHTML = parts.map((p) => p.innerHTML || p.textContent).join(""); }, addEventListener(name, run) { listeners[name] = run; } };
}
const page = () => { const parts = new Map(); return { ...element(), parts, querySelector: (name) => parts.get(name) || parts.set(name, element()).get(name) }; };

/** A launcher whose searches the test answers itself. */
function launcher() {
  const calls = [], opened = [], root = page();
  const it = fields(Object.create(OsAppLauncher.prototype), { log, t, escapeHtml: String, active: true, root, searchQuery: "", omniResults: [], selectedIndex: -1, selectedItemId: null,
    _searchGeneration: 0, _resultRevision: 0, activeActionMenuIndex: -1, applicationContract: null, showSpinner() {}, hideSpinner() {},
    renderFailure: (grid, text) => { grid.innerHTML = text; },
    filterAndRenderApps() { const grid = root.querySelector(".os-launcher-grid"); if (it.omniResults.length) grid.innerHTML = it.omniResults.map((r) => r.id).join(" "); else if (it.searchQuery) it.renderOmniResults(grid); else grid.innerHTML = "grid"; },
    handleOmniAction: async (item, actionId) => { opened.push([item.id, actionId]); },
    rpc: (_method, params) => new Promise((resolve, reject) => { calls.push({ params, answer: (results, more = {}) => { resolve({ query: params.query, results, pending: [], failed: [], ...more }); return tick(); }, fail: () => { reject(new Error("socket")); return tick(); } }); }) });
  const late = (call, items, more = {}) => it.handleStreamUpdate({ query: call.params.query, searchId: call.params.searchId, items, ...more });
  return { it, calls, opened, late, end: (call, more = {}) => late(call, [], { done: true, failed: [], ...more }),
    ids: () => it.omniResults.map((r) => r.id), seen: () => root.querySelector(".os-launcher-grid").innerHTML, said: () => root.querySelector(".os-launcher-status").textContent };
}

test("an empty first answer is \"Searching\" while sources are at work, and \"No matches\" only at their end", async () => {
  const l = launcher();
  void l.it.onSearchInput("Machines");
  await l.calls[0].answer([], { pending: ["files"] });
  assert.equal(l.seen().replace(/<[^>]+>/gu, ""), "Searching…"); assert.equal(l.said(), "Searching…"); assert.equal(l.it.isSearching, true);
  l.end(l.calls[0]);
  assert.match(l.seen(), /No matches found for "machines"/u); assert.match(l.said(), /No matches found/u); assert.equal(l.it.isSearching, false);
});

test("when a source failed, nobody says that nothing exists", async () => {
  const l = launcher();
  void l.it.onSearchInput("Machines");
  await l.calls[0].answer([], { failed: ["files"] });
  assert.match(l.seen(), /some places couldn't be searched/u); assert.doesNotMatch(l.said(), /No matches/u);
  void l.it.onSearchInput("Machine");
  await l.calls[1].answer([], { pending: ["files"] });
  l.end(l.calls[1], { failed: ["files"] });
  assert.match(l.seen(), /some places couldn't be searched/u);
  void l.it.onSearchInput("Mach");
  await l.calls[2].answer([], { pending: ["files"] });
  l.end(l.calls[2], { skipped: ["files"] });
  assert.match(l.seen(), /some places couldn't be searched/u, "no answer in time is not an empty answer"); assert.doesNotMatch(l.said(), /No matches/u);
});

test("a late result shows in an empty list at once, and the count is said at the end", async () => {
  const l = launcher();
  void l.it.onSearchInput("Files");
  await l.calls[0].answer([], { pending: ["files"] });
  l.late(l.calls[0], [app]);
  assert.deepEqual([l.ids(), l.it.selectedItemId, l.it.selectedIndex], [[app.id], app.id, 0]);
  l.end(l.calls[0]);
  assert.equal(l.said(), "Results: 1");
});

test("a late result never moves the row that is chosen, however good it is", async () => {
  const l = launcher();
  void l.it.onSearchInput("Files");
  await l.calls[0].answer([clip(1), clip(2), clip(3)], { pending: ["files"] });
  l.late(l.calls[0], [app]);
  assert.deepEqual([l.ids(), l.it.selectedIndex], [["clipboard:1", app.id, "clipboard:2", "clipboard:3"], 0]);
  l.it.selectedIndex = 2; l.it.selectedItemId = "clipboard:2";
  l.late(l.calls[0], [{ id: "files:1", rank: 850 }], { limit: 3 });
  assert.deepEqual([l.ids(), l.it.selectedItemId], [["clipboard:1", app.id, "clipboard:2"], "clipboard:2"]);
  // One of a private kind takes no place of another.
  l.late(l.calls[0], [{ id: "copied", rank: 100, private: ["clipboard"] }], { limit: 3 });
  assert.deepEqual(l.ids(), ["clipboard:1", app.id, "clipboard:2"], "behind the last place");
  l.it.omniResults = [app, clip(1), clip(2)]; l.it.selectedIndex = 0;
  l.late(l.calls[0], [{ id: "copied", rank: 330, private: ["clipboard"] }], { limit: 3 });
  assert.deepEqual(l.ids(), [app.id, "copied", "clipboard:1", "clipboard:2"]);
});

/** The list of a search box with three rows of 40 pixels, 100 pixels in sight, the pointer over the second one. */
function pointerOn(list, view, page = {}) {
  const before = globalThis.window;
  globalThis.window = { ...before, addEventListener: (name, run) => { page[name] = run; }, removeEventListener() {} };
  try {
    list.querySelectorAll = () => [0, 1, 2, 3].map((n) => ({ matches: () => n === 1, getBoundingClientRect: () => ({ top: n * 40 }) }));
    view.getBoundingClientRect = () => ({ bottom: 100 });
    return new ListPointer(list, view, "row");
  } finally { globalThis.window = before; }
}

test("the row under the moving pointer stays, and all rows in sight for a wheel or a finger; a pointer that only lies there holds nothing", async () => {
  const rows = [clip(1), clip(2), clip(3), clip(4)], at = (n) => rows.map((r) => r.id).toSpliced(n, 0, app.id);
  for (const [name, act, place] of [
    ["nothing", () => {}, 1], ["lies there", (list) => list.pointermove({ pointerType: "mouse", movementX: 0, movementY: 0 }), 1],
    ["mouse", (list) => list.pointermove({ pointerType: "mouse", movementX: 1, movementY: 0 }), 2],
    ["wheel", (_list, view) => view.wheel(), 3],
    ["finger", (list, _view, page) => { list.pointerdown({ pointerType: "touch", pointerId: 7 }); page.blur(); }, 3],
  ]) {
    const l = launcher(), list = element(), view = element(), page = {};
    l.it._pointer = pointerOn(list, view, page);
    void l.it.onSearchInput("Files");
    await l.calls[0].answer(rows, { pending: ["files"] });
    act(list.listeners, view.listeners, page);
    l.late(l.calls[0], [app]);
    assert.deepEqual(l.ids(), at(place), name);
    void l.it.onSearchInput("Files 2"); // the next list has not been touched
    await l.calls[1].answer(rows, { pending: ["files"] });
    l.late(l.calls[1], [app]);
    assert.deepEqual(l.ids(), at(1), `${name}, next search`);
  }
});

test("a list that is built anew leaves no listener behind", () => {
  const before = globalThis.window, heard = [];
  globalThis.window = { ...before, addEventListener: (...listener) => heard.push(listener), removeEventListener: (name, run, capture) => heard.splice(heard.findIndex((item) => item[0] === name && item[1] === run && Boolean(item[2]) === Boolean(capture)), 1) };
  try {
    const pointer = new ListPointer(element(), element(), "row");
    assert.equal(heard.length, 3);
    pointer.stop();
    assert.deepEqual(heard, []);
  } finally { globalThis.window = before; }
});

test("while a button or a finger is down the list stays as it is, also the end of the search; the click comes first", async () => {
  const l = launcher(), list = element(), page = {};
  l.it._pointer = pointerOn(list, element(), page);
  void l.it.onSearchInput("Files");
  await l.calls[0].answer([clip(1), clip(2)], { pending: ["files"] });
  list.listeners.pointerdown({ pointerType: "mouse", pointerId: 1 });
  l.late(l.calls[0], [app]); l.end(l.calls[0]);
  assert.deepEqual([l.ids(), l.said()], [["clipboard:1", "clipboard:2"], ""]);
  page.pointerup({ pointerId: 9 }); // another finger, elsewhere
  page.pointerup({ pointerId: 1 });
  assert.equal(l.ids().length, 2, "the click is still to come");
  await new Promise((resolve) => setTimeout(resolve, 70));
  assert.deepEqual([l.ids(), l.said()], [["clipboard:1", "clipboard:2", app.id], "Results: 3"]);
  list.listeners.pointerdown({ pointerType: "mouse", pointerId: 1 });
  void l.it.onSearchInput("Fi");
  page.pointerup({ pointerId: 1 });
  await l.calls[1].answer([clip(3)], { pending: ["files"] });
  await new Promise((resolve) => setTimeout(resolve, 70));
  assert.deepEqual(l.ids(), ["clipboard:3"], "what waited belongs to the search before");
});

test("the list drawn again stays where it was scrolled to", () => {
  const view = { ...element(), scrollTop: 120 };
  pointerOn(element(), view).redraw(() => { view.scrollTop = 0; });
  assert.equal(view.scrollTop, 120);
});

test("a new search begins at its first row, also after the list before was scrolled", () => {
  const view = { ...element(), scrollTop: 238 };
  pointerOn(element(), view).reset();
  assert.equal(view.scrollTop, 0);
});

test("the chosen row keeps the keyboard focus when late results are drawn", async () => {
  const l = launcher(), focused = [];
  void l.it.onSearchInput("Files");
  await l.calls[0].answer([clip(1), clip(2)], { pending: ["files"] });
  l.it.selectedIndex = 1;
  l.it.root.querySelectorAll = () => l.ids().map((id) => ({ focus: () => focused.push(id) }));
  const before = globalThis.document;
  try {
    globalThis.document = { activeElement: { closest: () => null } }; l.late(l.calls[0], [app]);
    assert.deepEqual(focused, []);
    globalThis.document = { activeElement: { closest: () => ({}) } }; l.late(l.calls[0], [clip(3)]);
    assert.deepEqual(focused, ["clipboard:2"]);
  } finally { globalThis.document = before; }
});

test("results of another search are not added, also when the same word is typed again", async () => {
  const l = launcher();
  void l.it.onSearchInput("Files"); void l.it.onSearchInput("Fil"); void l.it.onSearchInput("Files");
  await l.calls[2].answer([], { pending: ["files"] });
  l.late(l.calls[0], [app]); l.end(l.calls[0]);
  assert.deepEqual(l.ids(), []); assert.equal(l.it.isSearching, true);
});

test("late results that overtake the answer are not lost", async () => {
  const l = launcher();
  void l.it.onSearchInput("Files");
  l.late(l.calls[0], [app]); l.end(l.calls[0]);
  await l.calls[0].answer([clip(1)], { pending: ["files"] });
  assert.deepEqual(l.ids(), ["clipboard:1", app.id]); assert.equal(l.it.isSearching, false);
});

test("Enter before the answer opens the first result of this word, not one of the word before", async () => {
  const l = launcher();
  void l.it.onSearchInput("cal");
  await l.calls[0].answer([{ id: "apps:calculator", rank: 5 }]);
  void l.it.onSearchInput("calendar");
  assert.equal(l.it.openFirstWhenFound(), true);
  assert.deepEqual(l.opened, []);
  await l.calls[1].answer([{ id: "apps:calendar", rank: 5, opens: true }, { id: "apps:calculator", rank: 4 }]);
  assert.deepEqual(l.opened, [["apps:calendar", "default"]]);
  assert.equal(l.it.openFirstWhenFound(), false, "the list is there: Enter opens the chosen row");
});

test("Enter while nothing is found yet opens the first late result once; another word or closing forgets it", async () => {
  const l = launcher();
  void l.it.onSearchInput("report");
  await l.calls[0].answer([], { pending: ["files"] });
  assert.equal(l.it.openFirstWhenFound(), true);
  l.late(l.calls[0], [app]); l.late(l.calls[0], [clip(1)]);
  assert.deepEqual(l.opened, [[app.id, "default"]]);
  void l.it.onSearchInput("repo"); l.it.openFirstWhenFound(); void l.it.onSearchInput("rep");
  await l.calls[1].answer([app]); await l.calls[2].answer([app]);
  assert.equal(l.opened.length, 1);
});

test("a search that failed says so, and Enter waits for nothing", async () => {
  const l = launcher();
  void l.it.onSearchInput("Files");
  await l.calls[0].fail();
  assert.match(l.seen(), /Search isn't working right now/u); assert.equal(l.it.isSearching, false); assert.equal(l.it.openFirstWhenFound(), false);
});

test("the Assistant's search command returns when all sources have answered", async () => {
  const l = launcher(); let done = false;
  const asked = l.it.onSearchInput("Files", { strict: true }).then(() => { done = true; });
  await l.calls[0].answer([clip(1)], { pending: ["files"] });
  assert.equal(done, false);
  l.late(l.calls[0], [app]); l.end(l.calls[0]);
  await asked;
  assert.deepEqual(l.ids(), ["clipboard:1", app.id]);
});

test("while the More Actions menu of a row is open the list stays as it is; late results come when it closes", async () => {
  const l = launcher();
  void l.it.onSearchInput("Files");
  await l.calls[0].answer([clip(1), clip(2)], { pending: ["files"] });
  l.it.activeActionMenuIndex = 1;
  l.late(l.calls[0], [app]);
  assert.deepEqual(l.ids(), ["clipboard:1", "clipboard:2"]);
  l.it.closeActionMenu();
  await tick();
  assert.deepEqual(l.ids(), ["clipboard:1", app.id, "clipboard:2"]);
});

/** The search box on the desktop. */
async function desktopBox(run) {
  const socket = new Map(), calls = [], opened = [], body = page();
  const before = globalThis.document; globalThis.document = { addEventListener() {} };
  const window = globalThis.window, lifted = {}; globalThis.window = { ...window, addEventListener: (name, run) => { lifted[name] = run; }, removeEventListener() {} };
  try {
    const it = fields(Object.create(OsDesktopCanvas.prototype), { log, t, escape: String, el: (_tag, _cls, text) => ({ ...element(), textContent: text }),
      appClient: { socket: { on: (name, fn) => socket.set(name, fn), off: (name) => socket.delete(name) } },
      executeDesktopSearchAction: (item) => opened.push(item.id),
      renderDesktopSearchResults(box, results, query, ...rest) { if (results.length) box.innerHTML = results.map((r) => r.id).join(" "); else OsDesktopCanvas.prototype.renderDesktopSearchResults.call(it, box, results, query, ...rest); },
      rpc: (_method, params) => new Promise((resolve) => calls.push({ params, answer: (results, more = {}) => { resolve({ results, pending: [], failed: [], ...more }); return tick(); } })) });
    it.renderSearchWidget(body);
    const input = body.querySelector(".desktop-search-input");
    const list = body.querySelector(".desktop-search-results-scroll");
    list.querySelectorAll = () => []; list.getBoundingClientRect = () => ({ bottom: 100 });
    await run({ calls, opened, input, page: lifted, list: list.listeners, late: (call, items, more = {}) => socket.get("omnisearch:stream")({ searchId: call.params.searchId, items, ...more }),
      type: async (text) => { input.value = text; input.listeners.input(); await new Promise((resolve) => setTimeout(resolve, 110)); },
      key: (name, more = {}) => input.listeners.keydown({ key: name, preventDefault() {}, stopPropagation() {}, ...more }), enter(more) { this.key("Enter", more); }, seen: () => body.querySelector(".desktop-search-results-scroll").innerHTML.replace(/<[^>]+>/gu, "") });
  } finally { globalThis.document = before; globalThis.window = window; }
}

test("the box on the desktop keeps its list while a button is down, and says what did not answer in time", () => desktopBox(async (box) => {
  await box.type("Files");
  await box.calls[0].answer([clip(1)], { pending: ["files"] });
  box.list.pointerdown({ pointerType: "mouse", pointerId: 1 });
  box.late(box.calls[0], [app]); box.late(box.calls[0], [], { done: true, failed: [] });
  assert.equal(box.seen(), "clipboard:1");
  box.page.pointerup({ pointerId: 1 });
  await new Promise((resolve) => setTimeout(resolve, 70));
  assert.equal(box.seen(), `clipboard:1 ${app.id}`);
  await box.type("nothing");
  await box.calls[1].answer([], { pending: ["files"] });
  box.late(box.calls[1], [], { done: true, failed: [], skipped: ["files"] });
  assert.match(box.seen(), /some places couldn't be searched/u);
}));

test("the box on the desktop: searching, late results only of its own search, the end", () => desktopBox(async (box) => {
  await box.type("Files");
  await box.calls[0].answer([], { pending: ["files"] });
  assert.equal(box.seen(), "Searching…");
  box.late({ params: { searchId: "other" } }, [clip(9)]);
  assert.equal(box.seen(), "Searching…");
  box.late(box.calls[0], [app]); box.late(box.calls[0], [clip(1)]);
  assert.equal(box.seen(), `${app.id} clipboard:1`);
  await box.type("nothing");
  await box.calls[1].answer([], { pending: ["files"] });
  box.late(box.calls[1], [], { done: true, failed: ["files"] });
  assert.match(box.seen(), /some places couldn't be searched/u);
  await box.type("none");
  await box.calls[2].answer([]);
  assert.match(box.seen(), /No matches found for "none"/u);
}));

test("the box on the desktop: Enter right after typing opens the first result of the new word", () => desktopBox(async (box) => {
  await box.type("cal");
  await box.calls[0].answer([{ id: "apps:calculator", rank: 5 }]);
  box.input.value = "calendar"; box.input.listeners.input();
  box.enter();
  assert.deepEqual(box.opened, []);
  await box.calls[1].answer([{ id: "apps:calendar", rank: 5, opens: true }]);
  assert.deepEqual(box.opened, ["apps:calendar"]);
  await new Promise((resolve) => setTimeout(resolve, 110));
  assert.equal(box.calls.length, 2, "the waiting search was not started a second time");
}));

/** What a waiting Enter does with RESULT as the first one, in the launcher and in the box on the desktop. */
async function enterEarly(result, { elevated = false } = {}) {
  const l = launcher();
  void l.it.onSearchInput("word"); l.it.openFirstWhenFound(elevated);
  await l.calls[0].answer([result]);
  assert.deepEqual([l.ids()[0], l.it.selectedIndex], [result.id, 0], "it is shown and chosen");
  let desktop;
  await desktopBox(async (box) => {
    box.input.value = "word"; box.input.listeners.input(); box.enter({ ctrlKey: elevated });
    await box.calls[0].answer([result]);
    desktop = box.opened.length;
  });
  return [l.opened.length, desktop];
}

test("a waiting Enter opens; it never runs, ends, copies or changes anything: every source, both boxes", async () => {
  const OPENS = ["apps", "settings", "contacts", "files", "file-index", "help", "machines", "projects", "studio", "windows"];
  const appServer = { getService: async () => null };
  const service = new OmniSearchService(appServer);
  service.registry = new OmniSearchRegistry(appServer);
  await service.registry.initialize({});
  class New extends OmniSearchProvider { static id = "new-source"; }
  service.registry.providers.set("new-source", new New(appServer));
  const ran = [];
  for (const [id, source] of service.registry.providers) {
    const [result] = service.rankResults([source.createResult({ id: "x", title: "word" })], "word");
    const [launcherOpened, desktopOpened] = await enterEarly(result);
    assert.equal(launcherOpened, desktopOpened, id);
    if (launcherOpened) ran.push(id);
    assert.deepEqual(await enterEarly(result, { elevated: true }), [0, 0], `${id}: never as administrator`);
  }
  assert.deepEqual(ran.sort(), OPENS.filter((id) => service.registry.providers.has(id)).sort());
  assert.equal(ran.length, OPENS.length);
  const files = service.registry.getProvider("file-index");
  assert.deepEqual(await enterEarly(service.rankResults([files.createResult({ id: "x", title: "word", opens: false })], "word")[0]), [0, 0], "a result can be less than its source");
});

test("what a waiting Enter only showed needs a second Enter, not the end of a double press", async () => {
  const restart = { id: "system:restart", rank: 5, opens: false };
  const l = launcher();
  void l.it.onSearchInput("restart"); l.it.openFirstWhenFound();
  await l.calls[0].answer([restart]);
  assert.equal(l.it._run.tooSoon, true);
  await new Promise((resolve) => setTimeout(resolve, 430));
  assert.equal(l.it._run.tooSoon, false); assert.equal(l.it.openFirstWhenFound(), false, "now Enter acts on the chosen row");
  await desktopBox(async (box) => {
    box.input.value = "restart"; box.input.listeners.input(); box.enter();
    await box.calls[0].answer([restart]);
    box.enter(); box.enter({ repeat: true });
    assert.deepEqual(box.opened, []);
    await new Promise((resolve) => setTimeout(resolve, 430));
    box.enter({ repeat: true }); assert.deepEqual(box.opened, []);
    box.enter(); assert.deepEqual(box.opened, [restart.id]);
  });
});

test("Down and Enter on a row of the list before do nothing to the new list", () => desktopBox(async (box) => {
  await box.type("cal");
  await box.calls[0].answer([{ id: "apps:calculator", rank: 5, opens: true }, { id: "apps:calendar", rank: 4, opens: true }]);
  box.input.value = "cale"; box.input.listeners.input();
  box.key("ArrowDown"); box.enter();
  await box.calls[1].answer([{ id: "apps:other", rank: 5, opens: true }, { id: "apps:calendar", rank: 4, opens: true }]);
  box.enter(); box.key("ArrowDown");
  assert.deepEqual(box.opened, []);
}));
