// B-KEYS: a key the user guide promises, or the native window sends to the Browser's page, does
// something there. Ctrl+D, Alt+Left and Alt+Right were sent and nobody listened.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { ElementFixture, withBrowser } from "./helpers/browser-component-fixture.js";

const root = new URL("../", import.meta.url);

/** The Browser with its key handlers; `press` answers whether the page took the key. */
const keys = run => withBrowser(async context => {
  const { component, owner } = context;
  const part = () => Object.assign(new ElementFixture(), { emit(event) { for (const listener of this.listeners.get(event) || []) listener(); } });
  component.omniboxComponent = Object.assign(part(), component.omniboxComponent, { focusAndSelect() {}, suggestionsPopover: new ElementFixture() });
  delete component.omniboxComponent.on; delete component.omniboxComponent.off;
  component.toolbarComponent = part();
  component.bookmarksBarComponent.toggle = () => {};
  component.rpc = async () => ({});
  for (const panel of ["_openBookmarksManagerPanel", "_openClearDataPanel", "_openFindPanel", "_openDownloadsPanel", "_openHistoryPanel"]) component[panel] = () => {};
  component.tabs = [{ id: "a", title: "A", url: "https://a.test/" }];
  component.activeTabId = "a";
  context.nativeUrls.set("a", "https://a.test/");
  component.wireBrowserNavigation();
  const hotkeys = [];
  component.registerHotkey = (_id, combo) => hotkeys.push(combo);
  component._registerChromeShortcuts();
  const press = event => {
    let taken = false;
    const full = { ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, preventDefault() { taken = true; }, stopPropagation() {}, ...event };
    for (const listener of owner.listeners.get("keydown") || []) listener(full);
    return taken;
  };
  await run({ ...context, press });
});

test("Ctrl+D bookmarks the page and keeps it bookmarked, Alt+Left and Alt+Right go back and forward", () => keys(async ({ component, press, posted }) => {
  press({ key: "d", ctrlKey: true });
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(component.bookmarks.some(bookmark => bookmark.url === "https://a.test/"));
  press({ key: "D", ctrlKey: true });
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(component.bookmarks.filter(bookmark => bookmark.url === "https://a.test/").length, 1);
  press({ key: "ArrowLeft", altKey: true });
  await new Promise(resolve => setTimeout(resolve, 20));
  press({ key: "ArrowRight", altKey: true });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(posted.map(message => message.action).filter(action => action.startsWith("go_")), ["go_back", "go_forward"]);
}));

test("every key the native window hands to the page is taken there", () => keys(async ({ press }) => {
  const source = await readFile(new URL("../../shell/src/browser.rs", root), "utf8");
  const script = source.slice(source.indexOf("fn chrome_shortcut_script("), source.indexOf("thread_local!", source.indexOf("fn chrome_shortcut_script(")));
  const events = [...script.matchAll(/KeyboardEvent\('keydown',\s*\{([^}]*)\}\)/gu)].map(([, fields]) => ({
    key: /key:\s*'([^']+)'/u.exec(fields)[1], ctrlKey: /ctrlKey: true/u.test(fields), shiftKey: /shiftKey: true/u.test(fields), altKey: /altKey: true/u.test(fields)
  }));
  assert.ok(events.length >= 20, String(events.length));
  // The frame every app has takes its own keys (Search Tabs): what it registers there.
  const frame = await readFile(new URL("../system-ui-server/src/client/components/app-shell/OsAppShellBase.js", root), "utf8");
  const byFrame = event => event.ctrlKey && frame.includes(`{ key: "${event.key.toLowerCase()}", ctrlKey: true${event.shiftKey ? ", shiftKey: true" : ""} }`);
  // Escape has nothing to prevent: it closes what is open or stops the page.
  assert.deepEqual(events.filter(event => event.key !== "Escape" && !press(event) && !byFrame(event)), []);
}));

test("every shortcut in the user guide is taken, by the Browser or by the tab strip every app has", () => keys(async ({ press }) => {
  const guide = await readFile(new URL("docs/usage.md", root), "utf8");
  const table = guide.slice(guide.indexOf("## Keyboard Shortcuts"), guide.indexOf("## Expected behaviour"));
  const shortcuts = table.split("\n").filter(line => line.startsWith("| `")).flatMap(line => [...line.split("|")[1].matchAll(/`([^`]+)`/gu)].map(match => match[1]));
  assert.ok(shortcuts.length >= 20);
  const names = { Left: "ArrowLeft", Right: "ArrowRight" };
  const tabStrip = ["Ctrl+T", "Ctrl+W", "Ctrl+Tab", "Ctrl+Shift+Tab"];
  const dead = shortcuts.filter(shortcut => {
    const key = shortcut.endsWith("++") ? "+" : shortcut.split("+").at(-1);
    return !tabStrip.includes(shortcut) && !press({ key: names[key] || key, ctrlKey: shortcut.includes("Ctrl+"), shiftKey: shortcut.includes("Shift+"), altKey: shortcut.includes("Alt+") });
  });
  assert.deepEqual(dead, []);
}));
