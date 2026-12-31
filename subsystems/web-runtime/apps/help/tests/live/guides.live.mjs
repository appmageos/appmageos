// Help on a running system: a person finds and reads guides, goes back and forward, opens Help from another app's
// menu and from the launcher, and the Assistant does the same with its commands. It changes nothing on the computer.
// Whether the online documentation opens needs the internet; without it the button must be greyed.
// Run: just test-app-script <instance> <uid> help/tests/live/guides.live.mjs
import assert from "node:assert/strict";
import { LiveApp } from "./live-app.mjs";

const HELP = "org.appmage.Help", SETTINGS = "org.appmage.Settings";
const app = new LiveApp({ uid: process.argv[2], appId: HELP, name: "Help" });
const state = async () => (await app.assistant("app.state.read", { id: "help.state" })).value;
const reads = (reference) => app.until(async () => (await state()).guide?.reference === reference, `${reference} is not shown`);
const shown = async (code) => (await app.person([{ action: "eval", code }]))[0];
const click = (selector) => app.person([{ action: "wait", selector, state: "visible" }, { action: "click", selector }]);
const open = (guide) => click(`.help-list [data-open="${guide}"]`);
const text = () => shown('return document.querySelector(".help-guide")?.textContent.trim().length || 0;');
const others = async (appId) => (await app.rpc("DesktopWindowRpc.listWindows")).filter((one) => one.appId === appId);
const closeNew = async (appId, before) => {
  const known = new Set(before.map(({ id }) => id));
  for (const { id } of await others(appId)) if (!known.has(id)) await app.rpc("DesktopWindowRpc.performAction", { id, action: "close" });
};

try {
  await app.test("A person opens Help, reads the guide of Settings and one of its pages", { job: ["guide-open", "guides-list", "guide-read", "state"], way: "person", again: true }, async () => {
    if (!(await app.windows()).length) await app.openFromLauncher();
    await reads(`${HELP}/usage`);
    await open(`${SETTINGS}/panels/index`);
    await reads(`${SETTINGS}/panels/index`);
    await open(`${SETTINGS}/panels/wifi`);
    await reads(`${SETTINGS}/panels/wifi`);
    assert.ok(await text() > 200, "the guide is empty");
  });
  await app.test("Back and Forward with the buttons in the title bar", { job: ["guide-back", "guide-forward"], way: "person", again: true }, async () => {
    await click('button.oas-tb-button[data-i18n-aria-label="Back"]');
    await reads(`${SETTINGS}/panels/index`);
    assert.equal((await state()).canGoForward, true);
    await click('button.oas-tb-button[data-i18n-aria-label="Forward"]');
    await reads(`${SETTINGS}/panels/wifi`);
  });
  await app.test("The Assistant opens a guide and goes back", { job: ["guide-open", "guide-back", "guide-forward", "state"], way: "assistant" }, async () => {
    assert.equal((await app.assistant("help.guide.open", { guide: "org.appmage.Files" })).app, "org.appmage.Files");
    await app.assistant("help.guide.back");
    await reads(`${SETTINGS}/panels/wifi`);
    await app.assistant("help.guide.forward");
    assert.equal((await state()).guide.app, "org.appmage.Files");
  });
  await app.test("A guide that isn't there is said, and Help goes on working", { job: ["guide-open", "guide-read"], way: "failure" }, async () => {
    await assert.rejects(app.assistant("help.guide.open", { guide: "org.appmage.NoSuchApp" }));
    assert.equal(await shown('return Boolean(document.querySelector(".help-page [role=alert] button"));'), true);
    assert.equal((await app.rpc("HelpRpc.getGuide", { reference: `${SETTINGS}/no-such-guide` })).code, "GUIDE_NOT_FOUND");
    await app.assistant("help.guide.open", { guide: SETTINGS });
    assert.ok(await text() > 200);
  });
  await app.test("A person searches and opens what was found", { job: ["search-set", "guides-search"], way: "person", again: true }, async () => {
    await app.person([{ action: "type", selector: ".oas-tb-search-input", value: "connect a printer" }]);
    await app.until(async () => (await state()).found.length > 0, "Nothing was found");
    await click(".help-hit");
    await app.until(async () => /print/iu.test((await state()).guide.title), "The guide found is not shown");
  });
  await app.test("The Assistant searches and reads", { job: ["search-set", "guides-search", "guides-list", "guide-read"], way: "assistant" }, async () => {
    const { guides } = await app.rpc("HelpRpc.searchGuides", { query: "How do I change the wallpaper?" });
    assert.ok(guides.length);
    assert.ok((await app.rpc("HelpRpc.getGuide", { reference: guides[0].reference })).markdown.length > 100);
    assert.ok((await app.rpc("HelpRpc.listGuides")).apps.length > 10);
    await app.assistant("help.search.set", { query: "wallpaper" });
    assert.ok((await state()).found.length);
  });
  await app.test("What the commands refuse", { job: ["shortcuts-open", "online-open", "guides-list", "online-address", "state", "close", "guide-back", "guide-forward"], way: "failure" }, async () => {
    for (const command of ["shortcuts.open", "online.open"]) await assert.rejects(app.assistant(`help.${command}`, { guide: 5 }), command);
    await assert.rejects(app.assistant("app.state.read", { id: "help.nothing" }));
  });
  await app.test("A search without a result says so", { job: ["search-set", "guides-search"], way: "failure" }, async () => {
    await app.assistant("help.search.set", { query: "zzqqxx" });
    assert.deepEqual((await state()).found, []);
    assert.ok(await shown('return document.querySelector(".help-nothing")?.textContent.includes("zzqqxx");'));
    await app.assistant("help.search.set", { query: "" });
  });
  await app.test("The keyboard shortcuts open in Settings", { job: "shortcuts-open", way: "assistant" }, async () => {
    const before = await others(SETTINGS);
    await app.assistant("help.shortcuts.open");
    await app.until(async () => (await others(SETTINGS)).length > 0, "Settings did not open");
    await closeNew(SETTINGS, before);
  });
  await app.test("The online documentation opens in the Browser, or is greyed without the internet", { job: ["online-open", "online-address"], way: "assistant" }, async () => {
    assert.match((await app.rpc("HelpRpc.getOnlineDocsUrl")).url, /^https?:\/\/.+\/docs$/u);
    if (!(await state()).onlineDocs) return assert.rejects(app.assistant("help.online.open"));
    const before = await others("org.appmage.Browser");
    if (before.length) return app.notRun("The Browser opens the online documentation", { job: "online-open", way: "person" }, "The Browser is already open; its tabs are the person's");
    await app.assistant("help.online.open");
    await app.until(async () => (await others("org.appmage.Browser")).length > 0, "The Browser did not open");
    await closeNew("org.appmage.Browser", before);
  });
  await app.test("The buttons for the keyboard shortcuts and the online documentation", { job: ["shortcuts-open", "online-open", "online-address"], way: "person", again: true }, async () => {
    if (!(await app.windows()).length) await app.openFromLauncher();
    const settings = await others(SETTINGS), browser = await others("org.appmage.Browser");
    assert.equal(settings.length + browser.length, 0, "Settings or the Browser is already open");
    await click(".help-foot .os-button:nth-of-type(1)"); await app.until(async () => (await others(SETTINGS)).length === 1, "Settings did not open"); await closeNew(SETTINGS, settings);
    await app.until(async () => (await state()).onlineDocs, "There is no internet here");
    await click(".help-foot .os-button:nth-of-type(2)"); await app.until(async () => (await others("org.appmage.Browser")).length === 1, "The Browser did not open", 15_000); await closeNew("org.appmage.Browser", browser);
  });
  await app.test("The menu's Close closes Help", { job: "close", way: "person" }, async () => {
    await click(".oas-menu-button"); await app.overlay([{ action: "click", selector: ".os-context-menu .menu-item-left", words: "Close" }]);
    await app.until(async () => (await app.windows()).length === 0, "Help is still open"); await app.openFromLauncher();
  });
  await app.test("Settings' old Help page leads to the open Help window", { job: "guide-open", way: "person" }, async () => {
    await app.assistant("help.guide.open", { guide: "org.appmage.Files" });
    await app.rpc("DesktopAppRegistryRpc.launchApp", { id: SETTINGS, tab: "help" });
    await reads(`${SETTINGS}/panels/index`);
    assert.equal((await app.windows()).length, 1, "a second Help window opened");
  });
  await app.test("Help opened at a guide far down the list shows it in the list", { job: "guide-open", way: "reopen" }, async () => {
    await app.close();
    await app.rpc("DesktopAppRegistryRpc.launchApp", { id: HELP, tab: `${SETTINGS}/panels/printers` });
    app.target = await app.until(async () => {
      const found = await app.cli(["ui", "resolve", "--app-id", HELP, "--command", "app.menu.invoke"]);
      return Object.fromEntries(["appId", "surfaceKind", "windowInstanceId", "controllerInstanceId", "generation", "surface"].map((key) => [key, found[key]]));
    }, "Help did not become ready");
    await reads(`${SETTINGS}/panels/printers`);
    await app.until(() => shown('const list = document.querySelector(".help-list").getBoundingClientRect(), row = document.querySelector(".help-list [aria-current=page]").getBoundingClientRect(); return row.height > 0 && row.top >= list.top && row.bottom <= list.bottom + 1;'), "The open guide is not in sight in the list", 5000);
  });
  await app.test("Closed and opened again: its own guide, no old search and no way back", { job: ["close", "guide-open", "guide-back", "guide-forward", "search-set", "state"], way: "reopen" }, async () => {
    await app.assistant("help.search.set", { query: "wallpaper" });
    await app.close();
    await app.openFromLauncher();
    await reads(`${HELP}/usage`);
    const { query, canGoBack, canGoForward } = await state();
    assert.deepEqual([query, canGoBack, canGoForward], ["", false, false]);
  });
  await app.again();
} finally { await app.finish(); }
