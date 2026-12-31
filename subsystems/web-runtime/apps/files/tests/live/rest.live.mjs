// Files, the jobs that everyday.live.mjs and more.live.mjs leave out: going about, views, sorting, panels, tabs,
// searching, archives, deleting for good, the terminal drawer. Everything lies in one folder of its own; the view,
// the sorting and the panels are put back. Emptying the whole Trash and a USB stick are not in here.
// Run: just test-apps-live --instance <n> --app org.appmage.Files
import assert from "node:assert/strict";
import { chown, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { LiveApp } from "./live-app.mjs";

const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Files", name: "Files" });
const { home } = await app.rpc("FileManagerRpc.getUserDirectories"), owner = await lstat(home);
const folder = await mkdtemp(path.join(home, "appmage-live-files-rest-"));
await chown(folder, owner.uid, owner.gid);
app.cleanup(() => rm(folder, { recursive: true, force: true }));
const at = (...names) => path.join(folder, ...names), exists = (file) => lstat(file).then(() => true, () => false);
const file = async (name, text) => { await writeFile(at(name), text); await chown(at(name), owner.uid, owner.gid); return at(name); };
const dir = async (name) => { await mkdir(at(name)); await chown(at(name), owner.uid, owner.gid); return at(name); };
const read = async (id, input) => { const now = await app.assistant("app.state.read", input ? { id, input } : { id }); return now.value ?? now; };
const state = () => read("files.state");
const is = (test, what) => app.until(async () => { const now = await state(); return test(now) && now; }, what);

const LIST = ".ofm-browser", ADDRESS = ".ofm-address-input", SEARCH = ".ofm-search-input";
const row = (where) => `${LIST} [data-path=${JSON.stringify(where)}]`, TAB = (id) => `.oas-tab[data-tab-id=${JSON.stringify(id)}]`;
const click = (selector, words, more) => ({ action: "click", selector, ...(words ? { words } : {}), ...more });
const titled = (title) => click(`button[title="${title}"]`);
const press = (key, more = {}) => ({ action: "key", selector: LIST, key, ...more });
const see = (where, state = "visible") => ({ action: "wait", selector: row(where), state, timeout: 15_000 });
const goTo = (where, shows) => app.person([{ action: "doubleclick", selector: ".ofm-breadcrumbs", at: [-20, 14] }, { action: "wait", selector: ADDRESS }, { action: "type", selector: ADDRESS, value: where }, { action: "key", selector: ADDRESS, key: "Enter" }, ...(shows ? [see(shows)] : [])]);
const names = async () => app.person([{ action: "eval", code: `return [...document.querySelectorAll("${LIST} [data-path]")].filter((item) => item.offsetHeight).map((item) => item.dataset.path.split("/").pop());` }]).then(([list]) => [...new Set(list)]);
const inOrder = (want, what) => app.until(async () => (await names()).join() === want.join(), what);
const over = (words) => app.overlay([click(".os-context-menu .menu-item-left", words)]);
const onItem = async (where, words) => { await app.person([{ action: "contextmenu", selector: row(where) }]); await over(words); };
const refused = (command, input) => assert.rejects(app.assistant(command, input), `${command} took ${JSON.stringify(input)}`);
const typeIn = async (text) => { await app.person([click(".ofm-bottom-drawer .xterm-screen")]); await app.hands.do([{ text }, { key: "Enter" }]); app.used.real += 1; };

let was = null;
app.whileOpen(async () => {
  if (!was) return;
  for (const [command, input] of [["files.view.set", { mode: was.view }], ["files.sort.set", { by: was.sort.by, order: was.sort.order }], ["files.hidden.set", { show: was.showHidden }], ["files.panels.set", { preview: was.panels.preview, sidebar: was.panels.sidebar }], ["files.terminal.set-open", { open: was.terminal.open }]]) await app.assistant(command, input).catch(() => {});
});

try {
  const small = await file("b-small.txt", "x\n"), big = await file("a-big.md", "word ".repeat(4000)), hidden = await file(".hidden.txt", "h\n"), inner = await dir("Inner");
  const deep = await file("Inner/deep-needle.txt", "the pearl is in here\n"), gone = await file("c-gone.txt", "gone\n");

  await app.test("Go to a folder, back, forward, up, and see what is new", { job: ["navigate", "history-step", "refresh", "read-state", "read-entries"], way: "person" }, async () => {
    await app.openFromLauncher();
    was = await state();
    await goTo(folder, small);
    await app.person([{ action: "doubleclick", selector: row(inner) }, see(deep)]);
    await app.person([titled("Back"), see(small), titled("Forward"), see(deep), titled("Up"), see(small)]);
    const late = await file("d-late.txt", "late\n");
    await app.person([titled("Refresh"), see(late)]);
    await rm(late);
    await app.person([press("r", { ctrl: true }), see(late, "absent")]);
    assert.equal((await state()).path, folder);
    assert.equal((await read("files.entries")).rows.length, (await names()).length);
  });
  await app.test("Icons, list, tree; by size and name, the other way round; hidden files", { job: ["set-view", "set-sort", "set-hidden"], way: "person" }, async () => {
    for (const [title, mode] of [["Tree view", "tree"], ["Icon view", "icon"], ["List view", "grid"]]) { await app.person([titled(title)]); await is((now) => now.view === mode, `${title} is not shown`); }
    const sort = async (words) => { await app.person([titled("Sort Options")]); await over(words); };
    await sort("Size");
    await is((now) => now.sort.by === "size", "Not sorted by size");
    const first = (await names()).filter((name) => name !== "Inner");
    await sort("Reverse Order");
    await app.until(async () => (await names()).filter((name) => name !== "Inner").join() !== first.join(), "The order did not turn round");
    await sort("Name");
    if ((await state()).sort.order === "desc") await sort("Reverse Order");
    await inOrder(["Inner", "a-big.md", "b-small.txt", "c-gone.txt"], "Not in the order of the names");
    const { showHidden } = await state();
    await app.person([press("h", { ctrl: true }), see(hidden, showHidden ? "absent" : "visible"), titled("Show Hidden Files"), see(hidden, showHidden ? "visible" : "absent")]);
  });
  await app.test("Preview and properties beside the list", { job: ["set-panels", "read-entry"], way: "person" }, async () => {
    if (!(await state()).panels.preview) await app.person([press("p", { ctrl: true })]);
    await is((now) => now.panels.preview, "The panel is not shown");
    await app.person([click(row(small)), click("#right-tab-properties")]);
    await app.until(async () => (await app.person([{ action: "eval", code: 'return document.querySelector(".ofm-properties")?.innerText || "";' }]))[0].includes("b-small.txt"), "The properties are not those of the file");
    await app.person([click("#right-tab-preview"), press("p", { ctrl: true })]);
    await is((now) => !now.panels.preview, "The panel is still shown");
  });
  await app.test("A second tab, to and fro, and closed", { job: ["new-tab", "select-tab", "close-tab"], way: "person" }, async () => {
    const first = (await state()).activeTabId;
    await app.person([click(".oas-add-tab-button")]);
    const second = (await is((now) => now.activeTabId !== first, "No new tab came")).activeTabId;
    await app.person([click(TAB(first), null, { at: [30, 12] }), see(small)]);
    await app.person([click(TAB(second), null, { at: [30, 12] })]);
    await is((now) => now.activeTabId === second, "The tab is not in front");
    await app.person([press("w", { ctrl: true })]);
    await is((now) => !now.tabs.some((tab) => tab.id === second), "The tab is still open");
    await app.person([see(small)]);
  });
  await app.test("Mark one, several, all", { job: "set-selection", way: "person" }, async () => {
    await app.person([click(row(small))]);
    await is((now) => now.selection.count === 1, "Not one is marked");
    await app.person([press("a", { ctrl: true })]);
    await is((now) => now.selection.count === 4, "Not all are marked");
    await app.person([click(row(big))]);
    await is((now) => now.selection.count === 1, "Still several are marked");
  });
  await app.test("Find by name, by what is inside, and clear it", { job: ["search", "inspect-search", "clear-search"], way: "person" }, async () => {
    await app.person([press("f", { ctrl: true }), { action: "type", selector: SEARCH, value: "needle" }, see(deep), see(small, "absent")]);
    const { search } = await state();
    assert.equal(search.count, 1);
    await app.person([titled("Clear Search"), see(small), see(deep, "absent")]);
    await app.person([{ action: "sleep", ms: 500 }, press("f", { ctrl: true }), { action: "sleep", ms: 400 }, titled("Search Options"), click('.ofm-search-filter-menu input[value="content"]'), { action: "type", selector: SEARCH, value: "pearl" }, see(deep), see(small, "absent")]);
    await app.person([titled("Clear Search"), see(small)]);
    await app.person([{ action: "sleep", ms: 500 }, press("f", { ctrl: true }), { action: "sleep", ms: 400 }, titled("Search Options"), click('.ofm-search-filter-menu input[value="name"]'), press("Escape")]);
  });
  await app.test("Make a ZIP and unpack it, also beside what is there", { job: ["compress-archive", "extract-archive"], way: "person" }, async () => {
    await goTo(folder, inner);
    await onItem(inner, "Compress to ZIP");
    const zip = at("Inner.zip");
    await app.until(() => exists(zip), "There is no archive");
    await app.person([see(zip)]);
    await onItem(zip, "Extract Here");
    await app.overlay([click('.oud-actions [data-action="keep-both"]')]);
    const copy = await app.until(async () => (await names()).find((name) => name.startsWith("Inner") && name !== "Inner" && !name.endsWith(".zip")), "Nothing was unpacked");
    assert.equal(await readFile(at(copy, "deep-needle.txt"), "utf8"), "the pearl is in here\n");
    assert.equal(await readFile(deep, "utf8"), "the pearl is in here\n");
  });
  await app.test("Delete for good: no, then yes", { job: "delete-permanently", way: "person" }, async () => {
    await app.person([click(row(gone)), press("Delete", { shift: true })]);
    await app.overlay([click('.oud-actions [data-action="cancel"]')]);
    assert.ok(await exists(gone), "it went although the answer was no");
    await app.person([click(row(gone)), press("Delete", { shift: true })]);
    await app.overlay([click('.oud-actions [data-action="confirm"]')]);
    await app.until(async () => !(await exists(gone)), "The file is still there");
    await app.person([see(gone, "absent")]);
  });
  await app.test("The terminal at the bottom: open, type, read, close", { job: ["toggle-terminal-drawer", "type-in-drawer", "read-drawer"], way: "person" }, async () => {
    if ((await state()).terminal.open) await app.person([click(".ofm-status-term-link")]);
    await app.person([click(".ofm-status-term-link")]);
    await is((now) => now.terminal.open, "The drawer did not open");
    await app.person([{ action: "sleep", ms: 2500 }]);
    await typeIn(`echo $((40 + 2)) > ${at("typed.txt")}`);
    await app.until(async () => (await exists(at("typed.txt"))) && (await readFile(at("typed.txt"), "utf8")).trim() === "42", "What was typed did not run");
    await app.person([click(".ofm-status-term-link")]);
    await is((now) => !now.terminal.open, "The drawer is still open");
  });

  await app.test("What isn't there or isn't possible is refused, and nothing changes", { job: ["toggle-terminal-drawer", "read-state", "read-entries", "navigate", "history-step", "refresh", "set-view", "set-sort", "set-hidden", "set-panels", "new-tab", "select-tab", "close-tab", "set-selection", "read-entry", "delete-permanently", "search", "inspect-search", "cancel-search", "clear-search", "compress-archive", "extract-archive"], way: "failure" }, async () => {
    const now = await state(), none = at("none");
    await assert.rejects(app.assistant("app.state.read", { id: "files.state", input: { more: 1 } }));
    await assert.rejects(app.assistant("app.state.read", { id: "files.entries", input: { limit: 9000 } }));
    for (const [command, input] of [["files.terminal.set-open", { open: "yes" }], ["files.navigate", { path: none }], ["files.history.go", { direction: "sideways" }], ["files.refresh", { more: 1 }], ["files.view.set", { mode: "clouds" }], ["files.sort.set", { by: "taste", order: "asc" }], ["files.hidden.set", { show: "yes" }],
      ["files.panels.set", { rightTab: "secrets" }], ["files.tab.new", { path: none }], ["files.tab.select", { tabId: "none" }], ["files.tab.close", { tabId: "none" }], ["files.selection.set", { paths: [none] }], ["files.entry.read", { path: none }], ["files.entry.delete", { paths: [none] }], ["files.search.start", { query: "" }],
      ["files.search.inspect", { searchId: "none" }], ["files.search.cancel", { searchId: "none" }], ["files.search.clear", { more: 1 }], ["files.archive.compress", { paths: [none], archiveName: "none.zip" }], ["files.archive.extract", { archivePath: small }]]) await refused(command, input);
    const after = await state();
    for (const key of ["path", "view", "sort", "showHidden", "panels", "activeTabId"]) assert.deepEqual(after[key], now[key], `${key} changed`);
    assert.ok(await exists(small) && await exists(big) && !(await exists(at("none.zip"))));
  });

  await app.test("Closed and opened again, everything works", { job: ["read-state", "read-entries", "navigate", "history-step", "refresh", "set-view", "set-sort", "set-hidden", "set-panels", "new-tab", "select-tab", "close-tab", "set-selection", "read-entry", "search", "inspect-search", "clear-search", "compress-archive", "extract-archive", "delete-permanently", "toggle-terminal-drawer", "read-drawer", "read-details"], way: "reopen" }, async () => {
    await app.person([titled("List view")]);
    await app.close();
    await app.openFromLauncher();
    assert.equal((await state()).view, "grid", "the chosen view is remembered");
    await goTo(folder, small);
    await app.person([{ action: "doubleclick", selector: row(inner) }, see(deep), titled("Back"), see(small), titled("Refresh"), see(small)]);
    await app.person([titled("Tree view"), titled("Icon view"), see(small), press("h", { ctrl: true }), press("h", { ctrl: true }), titled("Sort Options")]);
    await over("Date Modified");
    await is((now) => now.sort.by === "date", "Not sorted by date");
    if (!(await state()).panels.preview) await app.person([press("p", { ctrl: true })]);
    await app.person([click(row(big)), click("#right-tab-properties"), { action: "wait", selector: ".ofm-properties" }, click("#right-tab-preview")]);
    await is((now) => now.selection.count === 1, "Not one is marked");
    const first = (await state()).activeTabId;
    await app.person([click(".oas-add-tab-button")]);
    const second = (await is((now) => now.activeTabId !== first, "No new tab came")).activeTabId;
    await app.person([click(TAB(first), null, { at: [30, 12] }), see(small), click(TAB(second), null, { at: [30, 12] }), press("w", { ctrl: true })]);
    await is((now) => !now.tabs.some((tab) => tab.id === second), "The tab is still open");
    await app.person([press("f", { ctrl: true }), { action: "type", selector: SEARCH, value: "needle" }, see(deep), titled("Clear Search"), see(small)]);
    await onItem(big, "Compress to ZIP");
    const zip = at("a-big.md.zip");
    await app.until(() => exists(zip), "There is no archive");
    await rm(big);
    await app.person([titled("Refresh"), see(zip)]);
    await onItem(zip, "Extract Here");
    await app.until(() => exists(big), "Nothing was unpacked");
    await app.person([see(zip), click(row(zip)), press("Delete", { shift: true })]);
    await app.overlay([click('.oud-actions [data-action="confirm"]')]);
    await app.until(async () => !(await exists(zip)), "The archive is still there");
    await app.person([click(".ofm-status-term-link")]);
    await is((now) => now.terminal.open, "The drawer did not open");
    await app.person([click(".ofm-status-term-link")]);
    await is((now) => !now.terminal.open, "The drawer is still open");
  });
} finally { await app.finish(); }
