// The right-click menu of a page (B-MENU).
import test from "node:test";
import assert from "node:assert/strict";
import { withBrowser } from "./helpers/browser-component-fixture.js";
import { BrowserPageMenu } from "../src/client/BrowserPageMenu.js";

const TAB = { id: "one", title: "one", url: "https://one.test/" };
/** Opens the menu for `detail` and presses the entry that starts with `label`; answers the labels shown. */
async function menu(run, detail, { label = "", marked = "", answers = {} } = {}) {
  await withBrowser(async ({ component, posted }) => {
    component.tabs = [{ ...TAB }]; component.activeTabId = "one";
    component._getBaseHeight = () => 80; component._zoomForTab = () => 1;
    component.t = (key, vars = {}) => key.replace(/\{(\w+)\}/gu, (_, name) => vars[name]);
    component.bus.request = async (action, payload) => { asked.push([action, payload]); return action === "evaluate_js" ? { ok: true, result: marked } : answers[action] ?? { ok: true }; };
    const asked = [], opened = [];
    let labels;
    component.settingsStore.searchEngine = () => ({ name: "DuckDuckGo", url: "https://duckduckgo.com/?q=" });
    component.newTab = options => opened.push(options);
    component.transients = { destroy() {}, open: async ({ props }) => { labels = props.items.map(item => item.label).filter(Boolean); return { closed: Promise.resolve({ reason: "action", action: props.items.find(item => label && item.label?.startsWith(label))?.id }) }; } };
    const page = new BrowserPageMenu(component, { toPng: async source => `png of ${source}` });
    await page.open({ tabId: "one", ...detail });
    await run({ labels, asked, opened, posted, component });
  });
}

test("the marked text is searched with the engine chosen in Settings", () => menu(({ labels, opened, component }) => {
  assert.ok(labels.includes("Search DuckDuckGo for “tea & cake”"), String(labels));
  assert.deepEqual(opened, [{ url: `${component.settingsStore.searchEngine().url}tea%20%26%20cake` }]);
}, { selection: true }, { label: "Search DuckDuckGo", marked: "  tea &\n cake " }));

test("nothing marked: no search entry, and the page is not asked", () => menu(({ labels, asked }) => {
  assert.equal(labels.some(label => label.startsWith("Search ")), false);
  assert.deepEqual(asked, []);
}, {}));

test("a long text is shortened in the menu only", () => menu(({ labels, opened }) => {
  assert.ok(labels.some(label => label.endsWith("…”")));
  assert.ok(opened[0].url.endsWith("x".repeat(200)));
}, { selection: true }, { label: "Search ", marked: "x".repeat(200) }));

test("Undo and Redo are there in a text field, and only there", async () => {
  await menu(({ labels, posted }) => {
    assert.ok(labels.includes("Undo") && labels.includes("Redo"));
    assert.ok(posted.some(message => message.action === "editing_command" && message.command === "Undo"));
  }, { editable: true }, { label: "Undo" });
  await menu(({ labels }) => assert.equal(labels.includes("Undo"), false), {});
});

test("Copy image: the picture is fetched for the tab and put on the clipboard as PNG", () => menu(({ asked }) => assert.deepEqual(asked, [
  ["fetch_image", { tabId: "one", uri: "https://one.test/a.webp" }],
  ["copy_png", { data: "png of data:image/webp;base64,AAAA" }]
]), { imageUri: "https://one.test/a.webp" }, { label: "Copy image", answers: { fetch_image: { ok: true, mimeType: "image/webp", data: "AAAA" } } }));

test("Copy image: a picture inside the page needs no network", () => menu(({ asked }) =>
  assert.deepEqual(asked, [["copy_png", { data: "png of data:image/png;base64,AAAA" }]]),
{ imageUri: "data:image/png;base64,AAAA" }, { label: "Copy image" }));

test("Copy image: a failure is said", async () => {
  const said = [];
  await withBrowser(async ({ component, owner }) => {
    owner.AppMageDialog = { request: async options => { said.push(options.message); } };
    component.bus.request = async () => ({ ok: false, error: { message: "network" } });
    await new BrowserPageMenu(component, { toPng: async () => "x" }).copyImage("one", "https://one.test/a.png");
  });
  assert.deepEqual(said, ["The picture could not be copied."]);
});
