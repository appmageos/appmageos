// Find, pictures, source, print and full screen: the page's menu and keys, and the commands beside them.
import test from "node:test";
import assert from "node:assert/strict";
import { BrowserPageControl } from "../src/client/BrowserPageControl.js";
import { withBrowser } from "./helpers/browser-component-fixture.js";

const withPage = (run, options) => withBrowser(async context => {
  const tab = context.component.newTab({ url: "https://tea.test/" });
  await run({ ...context, tab, sent: action => context.posted.filter(message => message.action === action) });
}, options);
/** The shell's answers to a search. */
const answers = (component, found, total) => {
  const send = component.bus.send.bind(component.bus);
  component.bus.send = (action, payload) => { send(action, payload); if (action === "find" && payload.text) queueMicrotask(() => { component.bus.emit("tab:find-result", { tabId: payload.tabId, found }); if (total !== undefined) component.bus.emit("tab:find-match-count", { tabId: payload.tabId, total }); }); };
};

test("find says whether the word is there and how often, and ends", () => withPage(async ({ component, sent }) => {
  answers(component, true, 7);
  assert.deepEqual((({ found, matches }) => ({ found, matches }))((await component.findInBrowserPage({ query: "tea", direction: "previous" })).result), { found: true, matches: 7 });
  assert.equal(sent("find").at(-1).forward, false);
  assert.equal((await component.findInBrowserPage({ query: "" })).result.ended, true);
}));

test("a word that is not there is not found; a page that does not answer is no result", () => withPage(async ({ component }) => {
  await assert.rejects(component.findInBrowserPage({ query: "tea" }), { code: "PAGE_NOT_READY" });
  answers(component, false);
  assert.equal((await component.findInBrowserPage({ query: "coffee" })).result.found, false);
}));

test("the source opens in its own tab; a source that does not arrive is said", () => withPage(async ({ component, tab }) => {
  const said = [];
  component.alertDialog = async text => { said.push(text); };
  component.bus.getPageSource = async () => ({ ok: false, error: { message: "gone" } });
  await component.viewPageSource(tab.id);
  assert.deepEqual([said.length, component.tabs.length], [1, 1]);
  await assert.rejects(component.showBrowserPageSource({}), { code: "NO_SOURCE" });
  component.bus.getPageSource = async () => ({ ok: true, source: "<p>tea</p>" });
  assert.equal((await component.showBrowserPageSource({})).verification.passed, true);
  assert.equal(component.tabs.at(-1).url, "view-source:https://tea.test/");
}));

test("pictures are listed and copied; a failure is a failure", () => withPage(async ({ component }) => {
  component.pageControl.images = async () => ({ ok: true, total: 1, images: [{ url: "https://tea.test/cup.png", description: "A cup", width: 300, height: 200 }] });
  assert.equal((await component.listPageImages({})).result.images[0].description, "A cup");
  const copied = [];
  component.pageMenu.copyPicture = async (_tab, url) => { if (url.endsWith("gone.png")) throw new Error("404 g-io"); copied.push(url); };
  await component.copyPageImage({ url: "https://tea.test/cup.png" });
  assert.deepEqual(copied, ["https://tea.test/cup.png"]);
  await assert.rejects(component.copyPageImage({ url: "https://tea.test/gone.png" }), error => error.code === "NOT_COPIED" && !/g-io/u.test(error.message));
  await assert.rejects(component.copyPageImage({ url: "file:///etc/hostname" }), { code: "INVALID_COMMAND_INPUT" });
}));

test("the page's script names each picture once, the largest first, and leaves out icons", () => {
  const img = (src, naturalWidth, naturalHeight, alt = "") => ({ src, naturalWidth, naturalHeight, closest: () => null, getAttribute: name => name === "alt" ? alt : null, getBoundingClientRect: () => ({ width: 10, height: 10 }) });
  const images = [img("https://t.test/dot.gif", 1, 1), img("https://t.test/s.png", 100, 50, "Small"), img("https://t.test/l.png", 900, 600, "Large\n cup"), img("https://t.test/l.png", 900, 600)];
  const document = { title: "Tea", body: { innerText: "" }, querySelector: () => null, querySelectorAll: selector => selector === "img" ? images : [] };
  let script;
  const control = new BrowserPageControl({ request: async (_action, payload) => { script = payload.script; return { ok: true }; } });
  return control.images("t").then(() => {
    const answer = new Function("document", "location", "getComputedStyle", `return ${script}`)(document, { href: "https://t.test/" }, () => ({ visibility: "visible", display: "block" }));
    assert.deepEqual(answer.images.map(({ url, description }) => [url, description]), [["https://t.test/l.png", "Large cup"], ["https://t.test/s.png", "Small"]]);
    assert.equal(answer.untrusted, true);
  });
});

test("print, developer tools and editing reach the page", () => withPage(async ({ component, tab, sent }) => {
  await component.printBrowserPage({});
  await component.inspectBrowserPage({});
  await component.editInPage({ action: "select-all" });
  assert.deepEqual([sent("print")[0].tabId, sent("inspect")[0].tabId, sent("editing_command")[0].command], [tab.id, tab.id, "SelectAll"]);
}));

test("full screen follows the window, not the wish", () => withPage(async ({ component, contract, sent }) => {
  const send = component.bus.send.bind(component.bus);
  component.bus.send = (action, payload) => { send(action, payload); if (action === "toggle_fullscreen") component.bus.emit("browser:fullscreen", { active: !component.pageTools.fullscreen }); };
  assert.equal((await component.setBrowserFullscreen({ enabled: true })).verification.passed, true);
  await component.setBrowserFullscreen({ enabled: true });
  assert.deepEqual([sent("toggle_fullscreen").length, contract.read("browser.state").value.fullscreen], [1, true]);
}));

test("pages in private windows stay out of it", () => withPage(async ({ component }) => {
  for (const run of [() => component.findInBrowserPage({ query: "tea" }), () => component.listPageImages({}), () => component.showBrowserPageSource({}), () => component.editInPage({ action: "copy" })])
    await assert.rejects(run(), { code: "PRIVATE_TAB" });
}, { incognito: true }));
