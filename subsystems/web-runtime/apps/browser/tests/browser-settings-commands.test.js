// The Browser's settings and the zoom: the Settings page and the commands are one path (B-SET).
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { withBrowser, ElementFixture } from "./helpers/browser-component-fixture.js";
import { SettingsPanel } from "../src/client/components/panels/SettingsPanel.js";

const saved = storage => JSON.parse(storage.get("appmage.browser.settings") || "{}");
const folders = async (method, { filePath } = {}) => {
  if (method === "FileManagerRpc.getUserDirectories") return { home: "/home/u" };
  if (method === "FileManagerRpc.getFileMetadata") { if (filePath === "/home/u/Files") return { isDirectory: true }; if (filePath === "/home/u/a.txt") return { isDirectory: false }; throw new Error("ENOENT"); }
  throw new Error(method);
};

/** The page as the overlay shows it, with the desktop between the two: an interaction reaches the app, a finished panel only its `closed`. */
async function settingsPage(component) {
  const updates = [], closed = [];
  let onInteraction, shown;
  const handle = { update: async ({ props }) => { updates.push(props); draw(props); }, close: async reason => { closed.push(reason); } };
  const answers = [];
  const el = (tag, className = "", text = "") => { const node = new ElementFixture(tag); node.className = className; node.textContent = text;
    if (tag === "select") Object.defineProperty(node, "value", { get: () => (node.children.find(option => option.selected) ?? node.children[0])?.value });
    return node; };
  const draw = props => {
    const container = el("div");
    new SettingsPanel({ container, el, t: key => key, interact: (action, payload) => answers.push(onInteraction({ action, payload }, handle)), finish: action => closed.push(action),
      button: (className, label, run) => { const node = el("button", className, label); node.addEventListener("click", run); return node; } }).render(props);
    const all = node => [node, ...node.children.flatMap(all)];
    shown = all(container);
  };
  component._openBrowserPanel = async (_kind, options) => { onInteraction = options.onInteraction; draw(options.props); return handle; };
  await component._openSettingsPanel();
  return { closed, updates, inputs: () => shown.filter(node => node.tagName === "INPUT"), text: () => shown.map(node => node.textContent).filter(Boolean),
    press: async label => { shown.find(node => node.tagName === "BUTTON" && node.textContent === label).click(); await Promise.all(answers); } };
}

test("Save on the Settings page saves", () => withBrowser(async ({ component, storage }) => {
  component.rpc = folders;
  const page = await settingsPage(component);
  page.inputs()[0].value = "example.com";
  await page.press("Save");
  assert.equal(saved(storage).homepage, "https://example.com");
  assert.deepEqual(page.closed, ["saved"]);
}));

test("what can't be saved is said on the page, which keeps what was typed", () => withBrowser(async ({ component, storage }) => {
  component.rpc = folders;
  const page = await settingsPage(component);
  page.inputs()[0].value = "https://kept.test/";
  page.inputs()[2].value = "/home/u/gone";
  await page.press("Save");
  assert.deepEqual([page.closed, saved(storage).homepage], [[], undefined]);
  assert.ok(page.text().includes("The downloads folder is not there. Choose a folder that exists."));
  assert.deepEqual([page.inputs()[0].value, page.inputs()[2].value], ["https://kept.test/", "/home/u/gone"]);
}));

test("Browse keeps what was changed on the page and saves nothing yet", () => withBrowser(async ({ component, storage }) => {
  component._browseDownloadsDir = async () => "/home/u/Files";
  const page = await settingsPage(component);
  page.inputs()[0].value = "https://kept.test/";
  await page.press("Browse…");
  assert.deepEqual([page.inputs()[0].value, page.inputs()[2].value], ["https://kept.test/", "/home/u/Files"]);
  assert.equal(saved(storage).downloadsDir, undefined);
}));

test("every button of a panel is heard by the Browser", async () => {
  const root = new URL("../src/client/", import.meta.url), panels = new URL("components/panels/", root);
  const code = (await Promise.all(["components/OsBrowserApp.js", "BrowserDownloadActions.js", "BrowserLoginUI.js", "BrowserResubmission.js", "OsBrowserPasswordManager.js"].map(file => readFile(new URL(file, root), "utf8")))).join("\n");
  const deaf = [];
  for (const file of await readdir(panels)) {
    const source = await readFile(new URL(file, panels), "utf8");
    // A finished panel answers with its result; every other button is an interaction. A name heard only the other way does nothing.
    for (const [, how, action] of source.matchAll(/host\.(interact|finish)\("([\w-]+)"/gu)) {
      if (file === "FindPanel.js" && action === "find") continue; // what is left when it is neither next nor previous
      if (how === "finish" && ["cancel", "close", "deny"].includes(action)) continue;
      const heard = how === "finish" ? new RegExp(`result\\??\\.action === "${action}"`, "u") : new RegExp(`(?<!result\\??\\.)\\baction [!=]== "${action}"|(?<!result\\??\\.)\\baction === "[^"]*" \\|\\| event\\.action === "${action}"`, "u");
      if (!heard.test(code)) deaf.push(`${file}: ${how} ${action}`);
    }
  }
  assert.deepEqual(deaf, []);
});

test("browser.settings.set changes what is named and reads it back", () => withBrowser(async ({ component, contract, storage, posted }) => {
  component.rpc = folders;
  const done = await component.setBrowserSettings({ homepage: "about:newtab", searchEngine: "bing", downloadsDir: "~/Files", trackingPreventionEnabled: false });
  assert.equal(done.verification.passed, true);
  assert.deepEqual([saved(storage).searchEngine, saved(storage).downloadsDir], ["bing", "/home/u/Files"]);
  assert.equal(posted.findLast(message => message.action === "set_tracking_prevention").enabled, false);
  assert.equal(contract.read("browser.settings").value.searchEngine, "bing");
}));

test("settings that can't work are refused and change nothing", () => withBrowser(async ({ component, storage }) => {
  component.rpc = folders;
  for (const patch of [{ homepage: "green tea" }, { homepage: "javascript:alert(1)" }, { searchEngine: "custom" }, { searchEngine: "custom", searchEngineCustomUrl: "tea" },
    { downloadsDir: "/home/u/a.txt" }, { downloadsDir: "Files" }, { defaultZoom: 9 }, {}])
    await assert.rejects(component.setBrowserSettings(patch), { code: "INVALID_COMMAND_INPUT" }, JSON.stringify(patch));
  assert.equal(storage.has("appmage.browser.settings"), false);
}));

test("the zoom is of a website: every open tab of it, to the percent", () => withBrowser(async ({ component, contract, posted }) => {
  const [one, two, other] = ["https://one.test/", "https://one.test/b", "https://other.test/"].map(url => component.newTab({ url }));
  assert.equal((await component.setBrowserZoom({ tabId: one.id, percent: 125 })).result.percent, 125);
  const last = id => posted.findLast(message => message.action === "zoom" && message.tabId === id)?.factor;
  assert.deepEqual([last(one.id), last(two.id), contract.read("browser.state").value.zoomPercent], [1.25, 1.25, 100]);
  assert.equal(component.activeTabId, other.id);
  assert.equal((await component.setBrowserZoom({ tabId: one.id, change: "in" })).result.percent, 135);
  assert.equal((await component.setBrowserZoom({ tabId: one.id, change: "reset" })).result.percent, 100);
  await assert.rejects(component.setBrowserZoom({}), { code: "INVALID_COMMAND_INPUT" });
  await component.setBrowserSettings({ defaultZoom: 1.5 });
  assert.deepEqual([component.tabs.find(tab => tab.id === other.id).zoom, component.tabs.find(tab => tab.id === one.id).zoom], [1.5, 1]);
}));
