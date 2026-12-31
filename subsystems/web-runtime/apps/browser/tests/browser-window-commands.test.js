// Windows, closed tabs, profiles and the row of tabs: the menu, the keys and the commands are one path (B-TAB).
import test from "node:test";
import assert from "node:assert/strict";
import { withBrowser } from "./helpers/browser-component-fixture.js";

const launches = (component, answer = { success: true }) => {
  const calls = [];
  component.rpc = async (method, params) => { if (method === "DesktopAppRegistryRpc.launchApp") { calls.push(params); return typeof answer === "function" ? answer() : answer; } return {}; };
  return calls;
};
const page = (id, extra = {}) => ({ id, title: id, url: `https://${id}.test/`, ...extra });

test("the last closed tab comes back; with none, that is said", () => withBrowser(async ({ component, contract }) => {
  await assert.rejects(component.reopenBrowserTab({}), { code: "NOTHING_CLOSED" });
  assert.equal(contract.read("browser.state").value.canReopenTab, false);
  component.newTab({ url: "https://keep.test/" });
  const tab = component.newTab({ url: "https://tea.test/" });
  await component.closeTab(tab.id);
  assert.equal(contract.read("browser.state").value.canReopenTab, true);
  const back = await component.reopenBrowserTab({});
  assert.deepEqual([back.verification.passed, back.result.url], [true, "https://tea.test/"]);
  assert.equal(await component.reopenLastClosedTab(), null, "the key does nothing when there is nothing");
}));

test("a closed window comes back, or stays in the list and the person is told", () => withBrowser(async ({ component }) => {
  component._recordRecentlyClosed({ kind: "window", windowId: "w", tabs: [page("tea"), page("jam")], activeTabId: "tea" });
  const said = [];
  component.alertDialog = async text => { said.push(text); };
  launches(component, () => { throw new Error("spawn failed"); });
  await component.reopenLastClosedWindow();
  assert.equal(said.length, 1);
  await assert.rejects(component.reopenBrowserTab({ what: "window" }), error => error.code === "NOT_OPENED" && !/spawn/u.test(error.message));
  const calls = launches(component);
  assert.equal((await component.reopenBrowserTab({ what: "window" })).result.tabs, 2);
  assert.match(calls[0].url, /^about:restore-window#/u);
  assert.equal(component.windowActions.canReopen("window"), false);
}));

test("another window: plain, private, with a page or another profile", () => withBrowser(async ({ component, contract }) => {
  const calls = launches(component);
  const work = component.profiles.create("Work");
  await component.openBrowserWindow({});
  await component.openBrowserWindow({ private: true, url: "example.com" });
  await component.openBrowserWindow({ profileId: work });
  assert.deepEqual(calls.map(({ incognito, url, browserProfileId }) => [incognito, url, browserProfileId]), [[undefined, undefined, "default"], [true, "https://example.com", "default"], [undefined, undefined, work]]);
  await assert.rejects(component.openBrowserWindow({ profileId: "gone" }), { code: "NOT_FOUND" });
  assert.deepEqual(contract.read("browser.profiles").value.profiles.map(profile => profile.name), ["Default", "Work"]);
}));

test("a profile is made and its window opens; a name that is taken is refused", () => withBrowser(async ({ component }) => {
  const calls = launches(component);
  const made = await component.createBrowserProfile({ name: "Work" });
  assert.deepEqual([made.verification.passed, calls[0].browserProfileId], [true, made.result.id]);
  await assert.rejects(component.createBrowserProfile({ name: "work" }), { code: "INVALID_COMMAND_INPUT", message: "This profile name is already in use" });
}));

test("a private window reopens nothing and lists no profiles", () => withBrowser(async ({ component, contract }) => {
  await assert.rejects(component.reopenBrowserTab({}), { code: "PRIVATE_WINDOW" });
  await assert.rejects(component.createBrowserProfile({ name: "Work" }), { code: "PRIVATE_WINDOW" });
  assert.deepEqual(contract.read("browser.profiles").value.profiles, []);
}, { incognito: true }));

test("tabs are muted, kept running and moved", () => withBrowser(async ({ component, contract, posted }) => {
  const [one, two, three] = ["one", "two", "three"].map(name => component.newTab({ url: `https://${name}.test/` }));
  component.setTabKeepActive = (id, value) => { component.tabs.find(tab => tab.id === id).keepActive = value; };
  await component.muteBrowserTab({ tabId: one.id, muted: true });
  assert.equal(posted.findLast(message => message.action === "mute_tab" && message.tabId === one.id).mute, true);
  await component.keepBrowserTabActive({ tabId: two.id, keepActive: true });
  const shown = () => contract.read("browser.tabs").value.tabs;
  assert.deepEqual([shown()[0].isMuted, shown()[1].keepActive], [true, true]);
  assert.equal((await component.moveBrowserTab({ tabId: three.id, position: 1 })).verification.passed, true);
  assert.deepEqual(shown().map(tab => tab.id), [three.id, one.id, two.id]);
  component.tabs[0].pinned = true;
  assert.equal((await component.moveBrowserTab({ tabId: two.id, position: 1 })).result.position, 2, "a pinned tab stays in front");
}));

test("Home, Stop and the bookmarks bar", () => withBrowser(async ({ component, nativeUrls }) => {
  component.settingsStore.set({ homepage: "https://home.test/" });
  const tab = component.newTab({ url: "https://one.test/" });
  assert.equal((await component.openBrowserHome({})).verification.passed, true);
  assert.equal(nativeUrls.get(tab.id), "https://home.test/");
  component.tabs[0].isLoading = true;
  assert.equal((await component.stopBrowser({})).verification.passed, true);
  component.bookmarksBarComponent.toggle = visible => { component.bookmarksBarVisible = visible; };
  assert.equal((await component.setBrowserBookmarksBar({ visible: false })).verification.passed, true);
}));

test("Close Tab in the menu asks the person when text would be lost, and is no failed command", () => withBrowser(async ({ component }) => {
  let menu;
  component.setMenuModel = groups => { menu = groups; };
  delete component._updateMenu;
  component._updateMenu();
  const tab = component.newTab({ url: "https://form.test/" });
  let asked = 0;
  component.tabClosing.confirm = async () => { asked += 1; return false; };
  component.tabs.find(item => item.id === tab.id).loadedOnce = true;
  await menu.flatMap(group => group.items || []).find(item => item.id === "browser.tab.close").action();
  assert.equal(component.tabs.some(item => item.id === tab.id), true);
  assert.equal(asked, 1);
}));
