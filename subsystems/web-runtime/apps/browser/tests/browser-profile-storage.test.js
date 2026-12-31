import { BrowserLoginStore } from "../src/server/BrowserLoginStore.js";
import test from "node:test";
import assert from "node:assert/strict";
import { OsBrowserHistoryStore } from "../src/client/OsBrowserHistoryStore.js";
import { OsBrowserSettingsStore } from "../src/client/OsBrowserSettingsStore.js";

const work = "2809be2e-3c97-448a-90dc-11bf3b86c2dd";
const home = "c32df048-790d-4d69-b8d9-c57b05d58aaf";

function fixture() {
  const entries = new Map([
    ["appmage.browser.history", '[{"url":"https://old.example/"}]'],
    ["appmage.browser.settings", '{"defaultZoom":1.5}'],
    ["appmage.browser.session", '{"tabs":[]}']
  ]);
  const writes = [];
  const storage = {
    getItem: key => entries.get(key) ?? null,
    setItem(key, value) { writes.push(key); entries.set(key, value); },
    removeItem(key) { writes.push(key); entries.delete(key); }
  };
  return { entries, writes, storage };
}

test("default profile reads existing settings and history with zero migration writes", async () => {
  const { BrowserProfileStorage } = await import("../src/client/BrowserProfileStorage.js");
  const { entries, writes, storage } = fixture();
  const original = new Map(entries);
  const profile = new BrowserProfileStorage({ storage });
  assert.equal(new OsBrowserSettingsStore(profile).get().defaultZoom, 1.5);
  assert.equal(new OsBrowserHistoryStore(profile).get()[0].url, "https://old.example/");
  assert.equal(profile.getItem("appmage.browser.session"), '{"tabs":[]}');
  assert.deepEqual(writes, []);
  assert.deepEqual(entries, original);
});

test("named profiles share only their own settings, history and restore data", async () => {
  const { BrowserProfileStorage } = await import("../src/client/BrowserProfileStorage.js");
  const { storage, entries } = fixture();
  const open = profileId => new BrowserProfileStorage({ profileId, storage });
  const first = open(work);
  new OsBrowserSettingsStore(first).set({ defaultZoom: 2 });
  new OsBrowserHistoryStore(first).addVisit("https://work.example/", "Work");
  first.setItem("appmage.browser.session", "work");
  assert.equal(entries.get("appmage.browser.profiles." + work + ".session"), "work");
  assert.equal(new OsBrowserHistoryStore(open(work)).get()[0].title, "Work");
  assert.equal(new OsBrowserSettingsStore(open(work)).get().defaultZoom, 2);
  assert.deepEqual(new OsBrowserHistoryStore(open(home)).get(), []);
  assert.equal(new OsBrowserSettingsStore(open(home)).get().defaultZoom, 1);
  open(home).removeItem("appmage.browser.session");
  assert.equal(open(work).getItem("appmage.browser.session"), "work");
  assert.equal(open("default").getItem("appmage.browser.session"), '{"tabs":[]}');
});

test("private storage never touches disk, including reads and removal", async () => {
  const { BrowserProfileStorage } = await import("../src/client/BrowserProfileStorage.js");
  const storage = new Proxy({}, { get() { throw Error("persistent access"); } });
  const open = () => new BrowserProfileStorage({ storage, profileId: work, incognito: true });
  const a = open();
  const key = "appmage.browser.history";
  a.setItem(key, "temporary");
  assert.equal(a.getItem(key), "temporary");
  assert.equal(open().getItem(key), null);
  a.removeItem(key);
  assert.equal(a.getItem(key), null);
});

test("invalid identities and attempts to address another namespace fail closed", async () => {
  const { BrowserProfileStorage } = await import("../src/client/BrowserProfileStorage.js");
  const { storage } = fixture();
  for (const profileId of ["", null, "../default", work.toUpperCase(), work + "\n", {}, "00000000-0000-0000-0000-000000000000"]) {
    assert.throws(() => new BrowserProfileStorage({ profileId, storage }));
  }
  const p = new BrowserProfileStorage({ storage });
  for (const key of ["theme", "appmage.browser.profiles." + work + ".settings", "appmage.browser."]) {
    assert.throws(() => p.getItem(key));
  }
});

import { ElementFixture, withBrowser } from "./helpers/browser-component-fixture.js";

test("a new profile reopens its own data and never joins default account sync", async () => {
  const storage = new Map();
  let profileId;
  await withBrowser(async ({ component }) => {
    profileId = component.profiles.create("Work");
    assert.equal(component.profiles.name(profileId), "Work");
    assert.throws(() => component.profiles.create("   "));
    component.historyStore.addVisit("https://old.example/", "Old");
    component._setOriginPermission("https://a.example", "camera", true);
  }, { storage });
  await withBrowser(async ({ component }) => {
    assert.equal(component.profileId, profileId);
    assert.deepEqual(component.historyStore.get(), []);
    assert.equal(component._getOriginPermission("https://a.example", "camera"), null);
    component._setOriginPermission("https://a.example", "camera", false);
    component.historyStore.addVisit("https://new.example/", "New");
    assert.equal(await component.accountSync.syncKind("history"), "stopped");
  }, { profileId, storage });
  await withBrowser(async ({ component }) => {
    assert.equal(component.historyStore.get()[0].title, "New");
  }, { profileId, storage });
  const before = new Map(storage);
  await withBrowser(async ({ component }) => {
    assert.equal(component._getOriginPermission("https://a.example", "camera"), false);
    assert.deepEqual(component.historyStore.get(), []);
    component._setOriginPermission("https://a.example", "camera", true);
  }, { profileId, storage, incognito: true });
  assert.deepEqual(storage, before);
});

test("unavailable profiles reveal a measured error and only explicitly launch a fresh Default window", async () => {
  for (const profileId of [work, "invalid"]) {
    const storage = new Map([["appmage.browser.history", "unchanged"]]);
    await withBrowser(async ({ component, owner, posted }) => {
      owner.location.search += "&url=https://private.example/";
      const requests = [];
      component.rpc = async (...args) => requests.push(args);
      component.createShell = () => {
        component.chrome = new ElementFixture("header");
        return new ElementFixture();
      };
      const prior = globalThis.ResizeObserver;
      globalThis.ResizeObserver = class { observe() {} disconnect() {} };
      try {
        await component.render();
        const [notice] = component.container.children;
        const [message, button] = notice.children;
        assert.match(message.textContent, /profile.*unavailable/i);
        assert.equal(button.textContent, "Open Default profile");
        notice.getBoundingClientRect = () => ({ bottom: 153.4 });
        component._updateBaseHeight();
        assert.ok(posted.some(p => p.action === "set_chrome_height" && p.height === 154));
        assert.equal(component.profileStorage, undefined);
        assert.equal(component.applicationContract.read("browser.state").value.bookmarksCount, 0);
        assert.equal(component.applicationContract.read("browser.state").value.spellCheck, null);
        await assert.rejects(() => component.setBrowserSpellCheck({ enabled: false }), { code: "PROFILE_UNAVAILABLE" });
        assert.equal(component.accountSync, undefined);
        assert.equal(component.newTabSpare, undefined);
        assert.throws(() => component.newTab({ url: "https://private.example/" }), /unavailable/i);
        assert.deepEqual(requests, []);
        assert.equal(await component.confirmContentClose(), true, "it has no pages to ask, so it closes");
        button.click();
        assert.deepEqual(requests, [["DesktopAppRegistryRpc.launchApp", {
          id: "org.appmage.Browser", startupIntent: "new", browserProfileId: "default"
        }]]);
        assert.ok(!posted.some(p => ["new_tab", "navigate"].includes(p.action)));
        assert.deepEqual([...storage], [["appmage.browser.history", "unchanged"]]);
      } finally { globalThis.ResizeObserver = prior; }
    }, { profileId, storage });
  }
});

test("a named profile cannot read, overwrite or delete a default credential", async () => {
  const storage = new Map([["appmage.browser.profileName." + work, "Work"]]);
  const origin = "https://login.example";
  const legacy = { id: "old", attributes: { kind: "browser-password", origin, username: "a" } };
  const saved = [];
  const backend = new BrowserLoginStore({
    async getDatabases() { return [{ isDefault: true, path: "test" }]; },
    async getSecrets() { return { success: true, items: [legacy, ...saved] }; },
    async saveSecret({ item }) {
      assert.equal(item.id, undefined);
      saved.push({ ...item, id: "work" });
      return { success: true };
    },
    async deleteSecret() { assert.fail("Delete outside profile"); }
  });
  const rpc = (method, params) => {
    if (method === "OsBrowserRpc.listLogins") return backend.list(params);
    if (method === "OsBrowserRpc.deleteLogin") return backend.remove(params);
    if (method === "OsBrowserRpc.saveLogin") return backend.save(params);
    throw new Error("Unexpected operation " + method);
  };
  await withBrowser(async ({ component }) => {
    const manager = component.passwordManager;
    manager.rpc = rpc;
    assert.deepEqual(await manager.allCredentials(origin), []);
    assert.equal((await manager.deleteCredential("old", origin)).success, false);
    await manager.saveCredential(origin, "b", "synthetic");
    assert.equal(saved[0].attributes.browserProfileId, work);
    assert.deepEqual(await manager.allCredentials(origin), [{ id: "work", username: "b", origin }]);
  }, { storage, profileId: work });
  await withBrowser(async ({ component }) => {
    const manager = component.passwordManager;
    manager.rpc = rpc;
    assert.deepEqual(await manager.allCredentials(), [{ id: "old", origin, username: "a" }]);
  }, { storage });
});

test("profile menu creates an independent window, preserves the current identity and handles cancel", async () => {
  await withBrowser(async ({ component }) => {
    const calls = [];
    component.rpc = async (method, args) => { calls.push([method, args]); return { success: true }; };
    component._openBrowserPanel = async () => ({ closed: Promise.resolve({ reason: "dismiss" }) });
    await component._createProfile();
    assert.equal(calls.length, 0);
    component._openBrowserPanel = async () => ({ closed: Promise.resolve({ reason: "action", action: "ok", payload: { text: "Work" } }) });
    await component._createProfile();
    assert.equal(component.profileId, "default");
    const [method, launch] = calls[0];
    assert.equal(method, "DesktopAppRegistryRpc.launchApp");
    assert.equal(launch.startupIntent, "new");
    assert.equal(component.profiles.name(launch.browserProfileId), "Work");
    assert.notEqual(launch.browserProfileId, "default");
    await component._profileMenu().children.find(item => item.label === "Work").action();
    assert.deepEqual(calls[1], calls[0]);
  });
});

test("private windows cannot create persistent profiles", async () => {
  await withBrowser(async ({ component, storage }) => {
    const before = new Map(storage);
    assert.equal(component._profileMenu(), null);
    await component._createProfile();
    assert.deepEqual(storage, before);
  }, { incognito: true });
});

test("credential listing and updates stay scoped on the server and never request the whole Wallet", async () => {
  await withBrowser(async ({ component }) => {
    const manager = component.passwordManager;
    const calls = [];
    const origin = "https://login.example";
    manager.rpc = async (method, params) => {
      calls.push([method, params]);
      return { success: true, items: [] };
    };
    await manager.allCredentials(origin);
    assert.deepEqual(calls, [["OsBrowserRpc.listLogins", { profileId: "default", origin }]]);
    await manager.saveCredential(origin, "bob", "synthetic");
    assert.deepEqual(calls[1], ["OsBrowserRpc.saveLogin", { profileId: "default", origin, username: "bob", password: "synthetic" }]);
  });
});
