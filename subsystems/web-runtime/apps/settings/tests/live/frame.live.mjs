// The frame of Settings on a running system: opening a page, searching, going back, the app menu and closing. One
// setting is changed, how the clock shows the hour, and put back, also after a failed case. The administrator lock needs a person with a password: here only that Settings starts locked.
// Run: just test-app-script <instance> <uid> settings/tests/live/frame.live.mjs org.appmage.Settings
import assert from "node:assert/strict";
import { LiveApp } from "./live-app.mjs";

const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Settings", name: "Settings" });
const read = async (id) => (await app.assistant("app.state.read", { id })).value;
const state = () => read("settings.state");
const on = (panelId) => app.until(async () => { const { loadState } = await state(); return loadState?.panelId === panelId && loadState.phase !== "loading"; }, `The page ${panelId} did not open`);
const row = (panelId) => `.settings-sidebar [data-tab="${panelId}"]`;
const click = (selector) => app.person([{ action: "wait", selector, state: "visible", timeout: 15_000 }, { action: "click", selector }]);
const BOX = ".oas-tb-search-input", BACK = '[data-command="settings.panel.back"]';
/** An entry of the app menu, by its words in the code; the page shows them in the person's language. */
const menu = async (words) => {
  await click(".oas-menu-button");
  const row = `.os-context-menu [data-i18n="${words}"]`; // the desktop draws the app menu, above the window
  await app.overlay([{ action: "wait", selector: row, state: "visible", timeout: 10_000 }, { action: "eval", code: `document.querySelector(${JSON.stringify(row)}).closest("button").click();` }]);
};

try {
  await app.test("Open a page with a click, and the window's state names it", { job: ["open-page", "read-state"], way: "person" }, async () => {
    await app.openFromLauncher();
    await click(row("dock"));
    await on("dock");
    assert.equal((await state()).activePanel, "dock");
  });
  await app.test("The Assistant knows which pages there are and opens one", { job: ["open-page", "list-pages", "read-state"], way: "assistant" }, async () => {
    const { panels } = await read("settings.panels");
    const known = await app.rpc("OSConfigurationRpc.getSettingsPanels");
    const ids = (list) => list.map(({ id }) => id).sort();
    assert.deepEqual(ids(panels), ids(known));
    assert.deepEqual(ids(panels.filter((one) => one.available === false)), ids(known.filter((one) => one.availability?.available === false)));
    assert.equal((await app.assistant("settings.panel.open", { panelId: "about" })).phase, "ready");
    const off = panels.find((one) => one.available === false);
    if (off) assert.equal((await app.assistant("settings.panel.open", { panelId: off.id })).phase, "unavailable");
  });
  await app.test("A page that doesn't exist leaves the open one", { job: ["open-page", "list-pages", "read-state"], way: "failure" }, async () => {
    const { activePanel } = await state();
    await assert.rejects(app.assistant("settings.panel.open", { panelId: "no-such-page" }));
    assert.equal((await state()).activePanel, activePanel);
  });

  await app.test("Every page starts at its top, keeps the keyboard in the window, and scrolls with the wheel", { job: "open-page", way: "person" }, async () => {
    const [window] = await app.windows(), wrong = [];
    for (const action of ["maximize", "focus"]) await app.rpc("DesktopWindowRpc.performAction", { id: window.id, action });
    const look = async (before = "") => (await app.person([{ action: "eval", code: `${before}
      const page = document.querySelector(".settings-content"), now = document.activeElement;
      return { top: page.scrollTop, room: page.scrollHeight - page.clientHeight, focus: page.contains(now) ? "page" : now === document.body || !now ? "lost" : "beside" };` }]))[0];
    for (const { id, available } of (await read("settings.panels")).panels) {
      if (available === false) continue;
      await look(`const old = document.querySelector(".settings-content"); old.focus(); old.scrollTop = 400;`); // the page before was scrolled down
      await app.assistant("settings.panel.open", { panelId: id });
      await on(id);
      const at = await look();
      if (at.top !== 0) wrong.push(`${id} starts at ${at.top}`);
      if (at.focus !== "page") wrong.push(`${id}: the keyboard is ${at.focus}`);
      if (at.room < 60) continue; // nothing to scroll
      await app.turnRealWheel(0.7, 0.6);
      if (!((await look()).top > 0)) wrong.push(`${id} doesn't scroll`);
    }
    assert.deepEqual(wrong, []);
  });

  await app.test("Back goes to the page before", { job: "go-back", way: "person" }, async () => {
    await click(row("dock")); await on("dock");
    await click(row("about")); await on("about");
    await click(BACK); await on("dock");
  });
  await app.test("Back by the Assistant", { job: "go-back", way: "assistant" }, async () => {
    await click(row("about")); await on("about");
    assert.equal((await app.assistant("settings.panel.back")).panelId, "dock");
  });

  await app.test("Search with the keyboard opens the first result", { job: ["search", "open-result"], way: "person" }, async () => {
    await app.person([{ action: "type", selector: BOX, value: "About" }, { action: "sleep", ms: 600 }, { action: "key", selector: BOX, key: "Enter" }]);
    await on("about");
  });
  await app.test("The Assistant searches and opens the result", { job: ["search", "open-result"], way: "assistant" }, async () => {
    await app.assistant("settings.search.set", { query: "Dock" });
    assert.ok((await state()).searchResults.includes("dock"));
    const { panelId } = await app.assistant("settings.search.open");
    assert.equal((await state()).activePanel, panelId);
  });
  await app.test("A search without a result says so and opens nothing", { job: ["search", "open-result"], way: "failure" }, async () => {
    const { activePanel } = await state();
    await app.assistant("settings.search.set", { query: "zzqqxx" });
    await app.person([{ action: "wait", selector: ".settings-search-empty", state: "visible" }]);
    await assert.rejects(app.assistant("settings.search.open"));
    assert.equal((await state()).activePanel, activePanel);
    await app.assistant("settings.search.set", { query: "" });
  });

  const PAGES = { "Keyboard Shortcuts": "keyboard", "About System": "about" }, MENU = ["menu-keyboard", "menu-about", "menu-guides"];
  const helpOpens = async () => {
    const found = async () => (await app.rpc("DesktopWindowRpc.listWindows")).filter((one) => one.appId === "org.appmage.Help");
    const [window] = await app.until(async () => { const all = await found(); return all.length && all; }, "Help did not open");
    await app.rpc("DesktopWindowRpc.performAction", { id: window.id, action: "close" });
    await app.until(async () => !(await found()).length, "Help is still open");
  };
  await app.test("The menu opens the shortcuts, About and the guides", { job: MENU, way: "person" }, async () => {
    for (const [words, panelId] of Object.entries(PAGES)) { await click(row("dock")); await on("dock"); await menu(words); await on(panelId); }
    await menu("Help"); await helpOpens();
  });
  await app.test("The Assistant opens the same three", { job: MENU, way: "assistant" }, async () => {
    for (const panelId of Object.values(PAGES)) assert.equal((await app.assistant("settings.panel.open", { panelId })).panelId, panelId);
    assert.equal((await app.assistant("settings.panel.open", { panelId: "help" })).openedApp, "org.appmage.Help");
    await helpOpens();
  });

  await app.test("A change made at the moment the window closes is stored", { job: ["menu-close", "open-page"], way: "reopen" }, async () => {
    const clock = () => app.rpc("OSConfigurationRpc.getSettings", { name: "locale" }), before = await clock(), box = "#clock-24h-checkbox";
    app.cleanup(async () => {
      await app.rpc("OSConfigurationRpc.saveSettings", { name: "locale", settings: before });
      const { use24h, timezone, ntp } = await clock();
      assert.deepEqual([use24h, timezone, ntp], [before.use24h, before.timezone, before.ntp], "the clock is not what it was");
    });
    await app.assistant("settings.panel.open", { panelId: "locale" });
    await app.person([{ action: "wait", selector: box, state: "enabled" }, { action: "eval", code: `document.querySelector("${box}").click(); setTimeout(() => window.AppMageWindow.close(), 20); return true;` }]);
    await app.until(async () => (await app.windows()).length === 0, "Settings is still open");
    app.target = null;
    assert.equal((await clock()).use24h, !before.use24h, "the change is lost");
    await app.openFromLauncher();
    await app.assistant("settings.panel.open", { panelId: "locale" });
    const [shown] = await app.person([{ action: "wait", selector: box, state: "enabled" }, { action: "eval", code: `return document.querySelector("${box}").checked;` }]).then((all) => all.slice(-1));
    assert.equal(shown, !before.use24h);
  });

  await app.test("Closed from the menu and opened again: no old search, and locked", { job: ["menu-close", "read-state", "open-page", "list-pages", "go-back", "search", "open-result", ...MENU], way: "reopen" }, async () => {
    await app.assistant("settings.search.set", { query: "Dock" });
    await menu("Close Settings");
    await app.until(async () => (await app.windows()).length === 0, "Settings is still open");
    app.target = null;
    await app.openFromLauncher();
    const now = await state();
    assert.deepEqual([now.searchQuery, now.isElevated], ["", false]);
  });
} finally {
  await app.finish();
}
