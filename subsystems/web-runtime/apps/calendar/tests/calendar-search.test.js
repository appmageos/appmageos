// Spec: docs/usage.md, "Search". A person types in the title bar's search and sees what was found: the real field
// (TitlebarSlots), store and result list in a real browser. Skipped (with a note) without one.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import path from "node:path";
import { CalendarStateStore } from "../src/client/CalendarStateStore.js";
import { OsCalendarApp } from "../src/client/components/OsCalendarApp.js";
import { calendarComponent, destroyCalendarComponent } from "./helpers/calendar-component-fixture.js";
import { findChrome } from "../../system-ui-server/tests/helpers/titlebar-layout.js";
import { browserFonts } from "../../../../../scripts/lib/test-browser-fonts.mjs";

const ROOT = path.resolve(import.meta.dirname, "../../.."), CLIENT = "/apps/system-ui-server/src/client";
const EVENTS = [{ id: "e1", title: "Dentist", startAtUtc: "2031-03-14T09:00:00Z" }, { id: "e2", title: "Dentist again", startAtUtc: "2031-03-15T09:00:00Z" }];

/** What runs in the page: `see()` is what a person sees under the bar, `out` goes back to the test. */
const PAGE = `<!doctype html><meta charset="utf-8"><style id="tb"></style><style id="app"></style>
<section class="oas-root" style="inline-size:1000px;block-size:500px"><header class="oas-chrome"><div class="oas-drag-surface"></div><div class="oas-actions-host"></div><div class="oas-window-controls"></div></header><main class="oas-workspace"><div class="calendar-header-pane"></div></main></section><pre id="out"></pre>
<script type="importmap">{"imports":{"@appmage/app-sdk/waiting-to-open":"/packages/app-sdk/src/client/waiting-to-open.js"}}</script>
<script type="module">
const out = {}, pause = (ms) => new Promise((r) => setTimeout(r, ms)), done = (more) => { document.getElementById("out").textContent = JSON.stringify({ ...out, ...more }); };
window.Logger = class { info() {} warn() {} error() {} debug() {} };
try {
  const { AppTitlebar, TITLEBAR_STYLES } = await import("${CLIENT}/components/app-shell/TitlebarSlots.js");
  const { CalendarStateStore } = await import("/apps/calendar/src/client/CalendarStateStore.js");
  const { CalendarHeader } = await import("/apps/calendar/src/client/components/CalendarHeader.js");
  document.getElementById("tb").textContent = TITLEBAR_STYLES;
  document.getElementById("app").textContent = await (await fetch("/styles")).text();
  const answers = [], ran = [];
  const store = new CalendarStateStore({ t: (key, p) => key.replace(/\\{(\\w+)\\}/gu, (_a, n) => p?.[n]), rpc: (method, params) => new Promise((resolve, reject) => answers.push({ query: params.query, resolve, reject })) });
  store.setExecutor(async (id, input) => { ran.push([id, input]); if (id === "calendar.search.set") await store.search(input.query); return {}; });
  const root = document.querySelector(".oas-root"), pane = root.querySelector(".calendar-header-pane");
  const header = new CalendarHeader(store); header.mount(pane); store.subscribe((state) => header.render(state));
  const spec = { center: { id: "calendar.search.set", kind: "search", command: "calendar.search.set", param: "query", placeholder: "Search events...", debounceMs: 20, value: () => store.state.searchQuery } };
  new AppTitlebar({ host: { t: (s) => s, config: {}, applicationContract: { commands: new Map([["calendar.search.set", { id: "calendar.search.set", enabled: () => true }]]), subscribe: () => () => {} }, titlebarCommand: (id, input) => store.run(id, input) },
    root, chrome: root.querySelector(".oas-chrome"), spacer: root.querySelector(".oas-drag-surface"), trailingHost: root.querySelector(".oas-actions-host"), windowControls: root.querySelector(".oas-window-controls"), workspace: root.querySelector(".oas-workspace"), config: spec, appName: "Calendar" });
  const field = root.querySelector(".oas-tb-search-input");
  const see = () => { const box = document.querySelector(".calendar-search-dropdown"); return box.getBoundingClientRect().height > 0 ? box.innerText.replace(/\\s+/gu, " ").trim() : ""; };
  const enter = async (text) => { field.focus(); field.value = text; field.dispatchEvent(new InputEvent("input", { bubbles: true })); await pause(60); };
  const key = (name) => field.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }));
  const answer = async (i, value) => { value instanceof Error ? answers[i].reject(value) : answers[i].resolve(value); await pause(20); };
  const marked = () => { const id = field.getAttribute("aria-activedescendant"), item = id && document.getElementById(id); return item?.getAttribute("aria-selected") === "true" && item.getAttribute("role") === "option" ? item.dataset.eventId : null; };
  const said = () => document.querySelector("[role=status]")?.textContent;
  const EVENTS = ${JSON.stringify(EVENTS)};
  await enter("Dentist"); out.while = see();
  await answer(0, EVENTS); out.found = see(); out.said = said?.();
  out.reader = [field.getAttribute("role"), field.getAttribute("aria-expanded"), document.getElementById(field.getAttribute("aria-controls"))?.getAttribute("role")];
  out.marks = ["ArrowDown", "ArrowDown", "ArrowDown", "ArrowUp"].map((name) => { key(name); return marked(); });
  key("Escape"); out.escaped = [see(), field.value, field.getAttribute("aria-expanded"), marked()];
  key("ArrowDown"); out.again = [see() !== "", marked()];
  key("ArrowDown"); key("Enter"); await pause(30); out.chosen = [ran.slice(-2), see(), field.value];
  await enter("nothing"); out.whileNone = see(); await answer(1, []); out.none = see();
  await enter("Den"); await enter("Dent"); await enter("Den"); // the first and the last search ask for the same words
  await answer(4, [EVENTS[0]]); await answer(3, EVENTS); await answer(2, []); out.newest = see();
  await enter("broken"); await answer(5, new Error("ECONNREFUSED 127.0.0.1")); out.failed = see();
  document.querySelector(".search-res-retry")?.click(); await pause(20); out.retry = see(); await answer(6, [EVENTS[1]]); out.after = see();
  await enter("Dentist"); const before = ran.length; field.value = "Dentist x"; key("Enter"); out.tooEarly = ran.length - before;
  await enter(""); out.empty = see();
  done();
} catch (error) { done({ error: String(error?.stack || error) }); }
</script>`;

const chrome = await findChrome();
test("typing in the search shows what is going on and what was found, by mouse, keyboard and screen reader", { skip: !chrome && "no browser", timeout: 90_000 }, async () => {
  const server = createServer(async (req, res) => {
    const { pathname } = new URL(req.url, "http://localhost");
    try {
      const body = pathname === "/" ? PAGE : pathname === "/styles" ? OsCalendarApp.styles : await readFile(path.join(ROOT, path.normalize(/^\/(?:components|core)\//u.test(pathname) ? CLIENT + pathname : pathname)));
      res.writeHead(200, { "content-type": pathname === "/" ? "text/html" : pathname === "/styles" ? "text/css" : "text/javascript" }).end(body);
    } catch { res.writeHead(404).end(); }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const work = await mkdtemp(path.join(tmpdir(), "calendar-search-"));
  let seen;
  try {
    const { stdout } = await promisify(execFile)(chrome, ["--headless=new", "--disable-gpu", "--no-sandbox", `--user-data-dir=${work}/profile`, "--window-size=1100,700", "--virtual-time-budget=20000", "--dump-dom", `http://127.0.0.1:${server.address().port}/`], { env: await browserFonts(work), timeout: 80_000, maxBuffer: 8 << 20 });
    seen = JSON.parse((stdout.match(/<pre id="out">([\s\S]*?)<\/pre>/u)?.[1] || "{}").replace(/&lt;/gu, "<").replace(/&gt;/gu, ">").replace(/&amp;/gu, "&"));
  } finally { server.close(); await rm(work, { recursive: true, force: true }); }
  assert.equal(seen.while, "Searching…", seen.error);
  assert.match(seen.found, /^Dentist \S.*Dentist again/u, "the list is there once the search has ended");
  assert.equal(seen.error, undefined);
  assert.deepEqual([seen.said, seen.reader], ["Results for “Dentist” (2)", ["combobox", "true", "listbox"]]);
  assert.deepEqual(seen.marks, ["e1", "e2", "e1", "e2"]);
  assert.deepEqual(seen.escaped, ["", "Dentist", "false", null], "Escape closes the list and keeps the words");
  assert.deepEqual(seen.again, [true, "e1"]);
  assert.deepEqual(seen.chosen, [[["calendar.event.select", { eventId: "e2" }], ["calendar.search.set", { query: "" }]], "", ""]);
  assert.deepEqual([seen.whileNone, seen.none], ["Searching…", 'No events found for "nothing"']);
  assert.match(seen.newest, /^Dentist \S+ \d+$/u, "an older answer replaces nothing, not even one for the same words");
  assert.equal(seen.failed, "The search didn't work. Try again", "no raw error, and not \"No events found\"");
  assert.equal(seen.retry, "Searching…");
  assert.match(seen.after, /^Dentist again/u);
  assert.equal(seen.tooEarly, 0, "Enter never opens a result of the words before");
  assert.equal(seen.empty, "");
});

test("the Assistant's search: a failed one is an error, one that somebody typed over says so", async () => {
  const answers = [], store = new CalendarStateStore({ rpc: (method, params) => (method === "CalendarRpc.searchEvents" ? new Promise((resolve, reject) => answers.push({ params, resolve, reject })) : Promise.resolve([])) });
  store.state = { ...store.state, loaded: true };
  const app = calendarComponent(store), turn = () => new Promise((resolve) => setTimeout(resolve, 5));
  try {
    const failing = app.commands.execute("calendar.search.set", { query: "a" });
    failing.catch(() => {});
    await turn(); answers[0].reject(new Error("no connection"));
    await assert.rejects(failing, /search didn't work/u);
    assert.deepEqual([store.state.isSearching, store.state.searchFailed, store.state.lastRefresh.ok], [false, true, null], "the calendar itself is not called out of date");
    const older = store.search("b"), newer = store.search("bc");
    answers[2].resolve(EVENTS); await newer; answers[1].resolve([]);
    assert.deepEqual([(await older).latest, store.state.searchResults.length, store.state.searchFailed], [false, 2, false]);
    const none = app.commands.execute("calendar.search.set", { query: "" });
    await none;
    assert.deepEqual([store.state.searchQuery, store.state.searchResults], ["", []]);
  } finally { destroyCalendarComponent(app); store.dispose(); }
});
