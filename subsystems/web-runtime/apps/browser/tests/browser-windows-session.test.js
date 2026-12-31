// Every window keeps its own tabs (B-TAB-9). Two windows used to share one saved session: the last to
// write won, and the other window's tabs were gone after the next start.
import test from "node:test";
import assert from "node:assert/strict";
import { withBrowser } from "./helpers/browser-component-fixture.js";
import { BrowserSessions } from "../src/client/BrowserSessions.js";
import { BrowserProfileStorage } from "../src/client/BrowserProfileStorage.js";

const settle = () => new Promise(resolve => setTimeout(resolve, 0));
const page = name => ({ id: name, title: name, url: `https://${name}.test/` });

/** One Browser window on a computer whose storage and open windows are shared with the others. */
const open = (computer, id, run) => withBrowser(async ({ component }) => {
  component.launched = [];
  component.rpc = async (method, params) => {
    if (method === "DesktopWindowRpc.listWindows") { if (computer.silent) throw new Error("no answer"); return computer.windows.map(windowInstanceId => ({ windowInstanceId })); }
    if (method === "DesktopAppRegistryRpc.launchApp") component.launched.push(params);
  };
  computer.windows = [...new Set([...computer.windows, id])];
  await run(component);
  computer.windows = computer.windows.filter(item => item !== id);
}, { storage: computer.storage, windowId: id });

const computer = () => ({ storage: new Map(), windows: [] });
const browse = (component, ...names) => { component.tabs = names.map(page); component.activeTabId = names[0]; component.saveBrowserState(); };
const titles = component => component.tabs.map(tab => tab.title);
/** Shows the window a launch asked for, as render() does. */
let windows = 0;
const shown = async (machine, launch) => {
  const name = launch.url.split("#")[1];
  let result;
  await open(machine, `window-new-${++windows}`, component => { assert.equal(component._restoreWindow(component.sessions.find(name)), true); result = titles(component); component.sessions.forget({ name: component.sessions.name }); });
  return result;
};

/** Two windows with their own tabs, ended the way `end` says. */
async function twoWindows(end) {
  const machine = computer();
  await open(machine, "shared-org.appmage.Browser", async first => {
    browse(first, "mail", "news");
    await open(machine, "window-2", async second => { browse(second, "maps"); await end({ first, second }); });
  });
  return machine;
}

for (const [how, end] of [
  ["a crash or power cut", () => {}],
  ["a log out", ({ first, second }) => { first._recordClosedWindow(); second._recordClosedWindow(); }]
]) test(`after ${how} both windows come back, each with its own tabs`, async () => {
  const machine = await twoWindows(end);
  await open(machine, "shared-org.appmage.Browser", async component => {
    assert.equal(await component.restoreBrowserState(), true);
    assert.deepEqual(titles(component), ["mail", "news"]);
    assert.equal(component.launched.length, 1);
    assert.deepEqual([component.launched[0].startupIntent, component.launched[0].browserProfileId], ["new", "default"]);
    assert.deepEqual(await shown(machine, component.launched[0]), ["maps"]);
    assert.deepEqual(component._recentlyClosed(), [], "what is open again is not offered as closed");
  });
});

test("a window closed long before the last one is not part of the last session", async () => {
  const machine = computer(), now = Date.now;
  await open(machine, "window-2", async component => { browse(component, "maps"); Date.now = () => now() - 3_600_000; try { component._recordClosedWindow(); } finally { Date.now = now; } });
  await open(machine, "window-3", async component => { browse(component, "news"); component._recordClosedWindow(); });
  await open(machine, "shared-org.appmage.Browser", async component => {
    await component.restoreBrowserState();
    assert.deepEqual([titles(component), component.launched], [["news"], []]);
    assert.equal(component._recentlyClosed().length, 1, "Reopen Closed Window still has it");
  });
});

test("an open window keeps its tabs when another one starts, also when the window list does not answer", async () => {
  for (const silent of [false, true]) {
    const machine = computer();
    await open(machine, "window-2", async component => {
      browse(component, "maps");
      machine.silent = silent;
      await open(machine, "shared-org.appmage.Browser", async first => {
        assert.equal(await first.restoreBrowserState(), false);
        assert.deepEqual(first.launched, []);
      });
      assert.deepEqual(component.sessions.find("window_2").tabs.map(tab => tab.title), ["maps"]);
    });
  }
});

test("the session saved by an earlier version is restored once", async () => {
  const machine = computer();
  machine.storage.set("appmage.browser.session", JSON.stringify({ tabs: [page("old")], activeTabId: "old" }));
  await open(machine, "shared-org.appmage.Browser", async component => {
    await component.restoreBrowserState();
    assert.deepEqual(titles(component), ["old"]);
    assert.equal(machine.storage.has("appmage.browser.session"), false);
  });
});

test("Reopen Closed Window: two reopened at once each show their own tabs; one that cannot open stays in the list", async () => {
  const machine = computer();
  for (const name of ["maps", "news"]) await open(machine, `window-${name}`, async component => { browse(component, name); component._recordClosedWindow(); component._recordClosedWindow(); });
  await open(machine, "window-4", async component => {
    browse(component, "mail");
    assert.equal(component._recentlyClosed().length, 2, "closing is recorded once per window");
    component.reopenLastClosedWindow(); component.reopenLastClosedWindow();
    assert.deepEqual([await shown(machine, component.launched[0]), await shown(machine, component.launched[1])], [["news"], ["maps"]]);
    component._recordRecentlyClosed({ kind: "window", tabs: [page("maps")], activeTabId: "maps" });
    component.rpc = async () => { throw new Error("no"); };
    component.reopenLastClosedWindow(); await settle();
    assert.deepEqual(component._recentlyClosed().map(entry => entry.tabs.map(tab => tab.title)), [["maps"]]);
    assert.deepEqual(component.sessions.records().map(record => record.name).filter(name => name.startsWith("reopen")), []);
  });
});

test("with restoring switched off nothing opens; the windows of a crash wait in Reopen Closed Window", async () => {
  const machine = await twoWindows(() => {});
  machine.storage.set("appmage.browser.settings", JSON.stringify({ restoreTabsOnStartup: false }));
  await open(machine, "shared-org.appmage.Browser", async component => {
    assert.equal(await component.restoreBrowserState(), false);
    assert.deepEqual([component.tabs.length, component.launched, component._recentlyClosed().length, component.sessions.records()], [0, [], 2, []]);
  });
});

test("records are per profile, a private window has none, and old ones do not pile up", () => {
  const values = new Map();
  const storage = { get length() { return values.size; }, key: index => [...values.keys()][index], getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key) };
  const work = "2809be2e-3c97-448a-90dc-11bf3b86c2dd";
  const sessions = (windowId, options = {}) => new BrowserSessions({ storage: new BrowserProfileStorage({ storage, ...options }), windowId });
  sessions("w").save({ tabs: [page("home")] });
  sessions("w", { profileId: work }).save({ tabs: [page("work")] });
  sessions("p", { incognito: true }).save({ tabs: [page("secret")] });
  const of = options => sessions("x", options).last().map(record => record.tabs[0].title);
  assert.deepEqual([of(), of({ profileId: work })], [["home"], ["work"]]);
  assert.equal(JSON.stringify([...values]).includes("secret"), false);
  for (let index = 0; index < 60; index += 1) sessions(`crashed-${index}`).save({ tabs: [page("x")] });
  sessions("w").close({ tabs: [page("home")] });
  assert.equal(sessions("w").records().length, 30);
  sessions("w").clear();
  assert.deepEqual([of(), of({ profileId: work })], [[], ["work"]]);
});
