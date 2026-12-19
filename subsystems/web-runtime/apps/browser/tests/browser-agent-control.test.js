import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { withBrowser } from "./helpers/browser-component-fixture.js";
import { OsBrowserToolbar } from "../src/client/components/OsBrowserToolbar.js";
import { extractComponentCapabilities } from "../../../../../scripts/lib/extract-component-capabilities.mjs";

test("Actual Browser helpers perform tab CRUD, strict targeting and native URL verification", async () => withBrowser(async ({ component, contract, nativeUrls }) => {
  const first = (await component.newBrowserTab({ url: "https://first.example/" })).result;
  const second = (await component.newBrowserTab({ url: "https://second.example/" })).result;
  assert.equal(contract.read("browser.state").value.activeTabId, second.id);
  assert.equal((await component.selectBrowserTab({ tabId: first.id })).verification.passed, true);
  assert.equal((await component.navigateBrowser({ tabId: first.id, url: "https://target.example/path" })).verification.passed, true);
  assert.equal(nativeUrls.get(first.id), "https://target.example/path");
  assert.equal((await component.closeBrowserTab({ tabId: second.id })).verification.passed, true);
  for (const input of ["https://wrong.example", { url: 123 }, { url: "x", extra: true }])
    await assert.rejects(component.navigateBrowser(input), { code: "INVALID_COMMAND_INPUT" });
  await assert.rejects(component.selectBrowserTab({ tabId: "missing" }), { code: "TARGET_NOT_READY" });
  assert.equal(contract.describe().commands.length, 16); // + browser.page.consent; ASSIST-browserform: + browser.page.fill assert.equal(contract.describe().states.length, 3);
}));

test("Browser navigation cannot verify from optimistic chrome state alone", async () => withBrowser(async ({ component, contract }) => {
  const tab = (await component.newBrowserTab({ url: "https://current.example/" })).result;
  component.tabs[0].url = "https://requested.example/";
  const abort = new AbortController(); let reads = 0;
  component.bus.request = async () => { reads++; abort.abort(); return { ok: true, result: "https://current.example/" }; };
  const evidence = await contract.commands.get("browser.navigate").verify({ url: "https://requested.example/" }, { tabId: tab.id }, { signal: abort.signal });
  assert.equal(evidence.passed, false); assert.equal(reads, 1);
}));

test("Native loading/history events update the same tab state exposed to agents", async () => withBrowser(async ({ component, contract }) => {
  const tab = (await component.newBrowserTab({ url: "https://owned.example/" })).result;
  component.bus.emit("tab:loading", { tabId: tab.id, isLoading: true, canGoBack: true, canGoForward: false });
  assert.equal(contract.read("browser.state").value.activeTabLoading, true);
  assert.equal(contract.read("browser.state").value.canGoBack, true);
  component.bus.emit("tab:loading", { tabId: tab.id, isLoading: false, canGoForward: true });
  assert.equal(contract.read("browser.state").value.activeTabLoading, false);
  assert.equal(contract.read("browser.state").value.canGoForward, true);
}));

test("Browser bookmark targeting and paginated readers use actual state with private redaction", async () => withBrowser(async ({ component, contract, storage }) => {
  const first = (await component.newBrowserTab({ url: "https://first.example/" })).result;
  const second = (await component.newBrowserTab({ url: "https://second.example/" })).result;
  const before = component.bookmarks.length;
  assert.equal((await component.bookmarkBrowserTab({ tabId: first.id })).verification.passed, true);
  assert.equal(component.activeTabId, second.id);
  assert.ok(JSON.parse(storage.get("appmage.browser.bookmarks")).some(item => item.url === "https://first.example/"));
  assert.equal(contract.read("browser.state").value.bookmarksCount, before + 1);
  assert.equal(contract.read("browser.tabs", { offset: 1, limit: 1 }).value.tabs[0].id, second.id);
  assert.equal(contract.read("browser.bookmarks", { limit: 1 }).value.bookmarks.length, 1);
  for (const value of [{ offset: -1 }, { limit: 101 }]) assert.throws(() => contract.read("browser.tabs", value), { code: "INVALID_COMMAND_INPUT" });
  component.isIncognito = true;
  assert.equal(contract.read("browser.state").value.activeTabUrl, "[incognito]");
  assert.ok(contract.read("browser.tabs").value.tabs.every(tab => tab.title === "[incognito]" && tab.url === "[incognito]"));
  assert.ok(contract.events({}).events.length > 0);
}));

test("Real human Back/Forward/Reload buttons share one executor without duplicate dispatch", async () => withBrowser(async ({ component, posted }) => {
  await component.newBrowserTab({ url: "https://owned.example/" });
  component.toolbarComponent = await component.initializeChild(new OsBrowserToolbar({ bus: component.bus }));
  await component.toolbarComponent.render(); component.toolbarComponent.setActiveTab(component.activeTabId);
  component.wireBrowserNavigation(); component.wireBrowserNavigation();
  for (const [button, action] of [["btnBack", "go_back"], ["btnForward", "go_forward"], ["btnReload", "reload"]]) {
    component.toolbarComponent[button].disabled = false;
    const before = posted.filter(row => row.action === action).length;
    component.toolbarComponent[button].click();
    // Back/Forward read the page's URL first (to verify the move), so the dispatch lands a moment later.
    for (let i = 0; i < 50 && posted.filter(row => row.action === action).length === before; i++) await new Promise(resolve => setTimeout(resolve, 5));
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(posted.filter(row => row.action === action).length, before + 1, action);
  }
}));

test("Browser scope readiness and disposal are enforced by the shared controller", async () => withBrowser(async ({ component, contract, controller, owner }) => {
  const query = { kind: "command", id: "app.state.read", value: { id: "browser.state" } };
  component._componentCapabilityReady = false;
  await assert.rejects(controller.executeSemantic(query), { code: "TARGET_NOT_READY" });
  component.markCapabilitiesReady();
  assert.equal((await controller.executeSemantic(query)).result.stateId, "browser.state");
  const own = component._componentCapabilityInstanceId;
  component.destroy();
  await assert.rejects(controller.executeSemantic({ ...query, componentInstanceId: own }), { code: "COMMAND_NOT_FOUND" });
  await assert.rejects(contract.execute("browser.tab.new", {}), { code: "CONTRACT_CLOSED" });
  assert.equal(controller.commands.size, 0);
  assert.equal([...owner.listeners.values()].reduce((sum, listeners) => sum + listeners.size, 0), 0, "All native and root window listeners released");
}));

test("Every Browser helper schema is source-derived and equal to runtime validation", async () => withBrowser(async ({ contract }) => {
  const root = fileURLToPath(new URL("../../../../../", import.meta.url));
  const source = fileURLToPath(new URL("../src/client/components/OsBrowserApp.js", import.meta.url));
  const extracted = await extractComponentCapabilities(source, root, { packageRoot: fileURLToPath(new URL("../src/client/", import.meta.url)) });
  assert.deepEqual(extracted.gaps, []);
  const actual = contract.describe();
  for (const kind of ["commands", "states"]) {
    assert.deepEqual(extracted[kind].map(item => item.id).sort(), actual[kind].map(item => item.id).sort());
    for (const item of extracted[kind]) assert.deepEqual(item.inputSchema, actual[kind].find(row => row.id === item.id).inputSchema, item.id);
  }
}));
