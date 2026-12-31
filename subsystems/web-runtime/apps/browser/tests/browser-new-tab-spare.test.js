import test from "node:test";
import assert from "node:assert/strict";
import { withBrowser } from "./helpers/browser-component-fixture.js";
import { OsBrowserNewTab } from "../src/client/components/OsBrowserNewTab.js";

function turnOn(component, more = {}) {
  const settings = component._getBrowserSettings.bind(component);
  component._getBrowserSettings = () => ({ ...settings(), preparedNewTab: true, ...more });
}

async function prepare(component, posted) {
  turnOn(component);
  component.newTab({ url: "https://example.org" });
  const count = posted.length;
  component.newTabSpare?.sample({ level: "normal", timestamp: Date.now() });
  component.newTabSpare?.prepare();
  const spare = posted.slice(count).find(p => p.action === "new_tab");
  assert.ok(spare, "expected one hidden native view");
  assert.equal(spare.active, false);
  assert.equal(spare.url, "about:newtab");
  assert.equal(spare.incognito, component.isIncognito);
  assert.equal(component._browserControllerSnapshot().tabs.length, 1);
  component.newTabSpare.prepare();
  assert.equal(posted.slice(count).filter(p => p.action === "new_tab").length, 1);
  return spare.tabId;
}

for (const incognito of [false, true]) {
  test("one ready spare becomes the foreground tab without another native load, private=" + incognito, async () => {
    await withBrowser(async ({component, posted}) => {
      const id = await prepare(component, posted);
      component.bus.request = async () => ({ ok: true, result: true });
      await component.newTabSpare.loaded(id);
      const count = posted.length;
      const tab = component.newTab();
      assert.equal(tab.id, id);
      assert.deepEqual(posted.slice(count).filter(p => ["new_tab", "switch_tab"].includes(p.action)).map(p => p.action), ["switch_tab"]);
      assert.notEqual(component.newTab().id, id);
    }, { incognito });
  });
}

test("a spare never replaces a popup, restored identity, background or external navigation", async () => {
  await withBrowser(async ({component, posted}) => {
    const id = await prepare(component, posted);
    component.bus.request = async () => ({ ok: true, result: true });
    await component.newTabSpare.loaded(id);
    for (const options of [{id:"restore"}, {id:"popup", skipNativeCreate:true}, {active:false}, {url:"https://example.org"}]) {
      const before = posted.filter(p => p.action === "new_tab").length;
      assert.notEqual(component.newTab(options).id, id);
      assert.equal(posted.filter(p => p.action === "new_tab").length, before + (options.skipNativeCreate ? 0 : 1));
    }
    component.newTabSpare.sample({level:"conserve", timestamp:Date.now()});
    assert.ok(posted.some(p => p.action === "close_tab" && p.tabId === id));
    assert.notEqual(component.newTab().id, id);
  });
});

test("a late, failed or redirected load cannot be promoted", async () => {
  await withBrowser(async ({component, posted}) => {
    const id = await prepare(component, posted);
    assert.notEqual(component.newTab().id, id, "no wait for an in-flight view");
    component.bus.emit("tab:url", {tabId:id,url:"https://example.org/"});
    component.bus.request = async () => ({ok:true,result:true});
    await component.newTabSpare.loaded(id);
    assert.ok(posted.some(p => p.action === "close_tab" && p.tabId === id));
    assert.notEqual(component.newTab().id, id);
  });
});

test("an invisible start page defers most visited and its external requests until shown", async () => {
  const page = Object.create(OsBrowserNewTab.prototype);
  let loads = 0, renders = 0;
  page.content = {};
  page._loadDials = () => { loads++; return []; };
  page._renderGrid = () => renders++;
  page._showDials?.(true);
  assert.equal(loads, 0);
  page._showDials?.(false);
  assert.equal(loads, 1);
  assert.equal(renders, 1);
});

test("Memory saver, a lost server and an unknown memory level keep the spare off", async () => {
  await withBrowser(async ({component, posted}) => {
    component.newTab();
    const spare = component.newTabSpare;
    turnOn(component);
    spare.prepare();
    spare.sample({level:"normal",timestamp:Date.now()});
    spare.sample(null);
    spare.prepare();
    turnOn(component, { memorySaver: true });
    spare.sample({level:"normal",timestamp:Date.now()});
    spare.prepare();
    assert.equal(posted.filter(p => p.action === "new_tab").length,1);
  });
});

test("a pressure signal during the readiness probe wins over a late success", async () => {
  await withBrowser(async ({component, posted}) => {
    const id = await prepare(component, posted);
    component.bus.request = async () => ({ok:true,result:true});
    const pending = component.newTabSpare.loaded(id);
    component.newTabSpare.sample({level:"reclaim",timestamp:Date.now()});
    await pending;
    assert.notEqual(component.newTab().id,id);
    assert.equal(posted.filter(p => p.action === "close_tab" && p.tabId === id).length,1);
  });
});

test("hidden native events cannot register a spare or trigger credential lookup", async () => {
  await withBrowser(async ({component, posted}) => {
    const tabId = await prepare(component, posted);
    const before = component._browserControllerSnapshot();
    let lookups = 0;
    component.passwordManager.findCredential = async () => { lookups++; return null; };
    for (const event of ["title", "tls", "favicon", "media", "loading", "autofill-requested"]) {
      component.bus.emit("tab:" + event, {tabId, title:"Spare", isLoading:true, origin:"http://localhost:7070"});
    }
    assert.deepEqual(component._browserControllerSnapshot(), before);
    assert.equal(lookups, 0);
    component.bus.emit("tab:close-requested", {tabId});
    assert.equal(component.newTabSpare.id, null);
    assert.deepEqual(component._browserControllerSnapshot(), before);
  });
});

for (const incognito of [false, true]) {
  test("preloaded view accepts only its own profile route, private=" + incognito, async () => {
    const profileId = "2809be2e-3c97-448a-90dc-11bf3b86c2dd";
    const storage = new Map([["appmage.browser.profileName." + profileId, "Work"]]);
    await withBrowser(async ({component, posted}) => {
      const id = await prepare(component, posted);
      const route = "http://localhost:7070/desktop?overlay=OsBrowserNewTab&browserProfileId=" + profileId +
        (incognito ? "&incognito=true" : "");
      component.newTabSpare.navigation(id, route);
      assert.equal(component.newTabSpare.id, id);
      component.bus.request = async (_, { script }) => {
        assert.ok(script.includes(JSON.stringify(route)));
        return { ok: true, result: true };
      };
      await component.newTabSpare.loaded(id);
      assert.equal(component.newTabSpare.ready, true);
      component.newTabSpare.navigation(id, route.replace(profileId, "default"));
      assert.equal(component.newTabSpare.id, null);
    }, { profileId, storage, incognito });
  });
}

test("without its setting no page is prepared, even while memory is fine", async () => {
  await withBrowser(async ({component, posted}) => {
    component.newTab();
    const before = posted.length;
    component.newTabSpare.sample({level:"normal",timestamp:Date.now()});
    component.newTabSpare.prepare();
    assert.equal(posted.slice(before).filter(p => p.action === "new_tab").length, 0);
  });
});
