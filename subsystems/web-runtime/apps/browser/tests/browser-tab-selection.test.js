import test from "node:test";
import assert from "node:assert/strict";
import { ElementFixture, withBrowser } from "./helpers/browser-component-fixture.js";
import { OsAppShellBase } from "../../system-ui-server/src/client/components/app-shell/OsAppShellBase.js";

test("non-opted shells keep the ordered registration, render, event and callback", () => {
  const calls = [];
  const shell = Object.assign(Object.create(OsAppShellBase.prototype), {
    config: {}, activeTabId: "a",
    uiController: { register: () => calls.push("register") },
    renderTabs: () => calls.push("render"),
    emit: (event, { id }) => calls.push([event, id]),
    onTabSelected: id => calls.push(id)
  });
  shell.selectTab("b");
  shell.selectTab("b");
  assert.deepEqual(calls, ["register", "render", ["tab-selected", "b"], "b"]);
});

function strip(component) {
  component.tabs = ["a", "b", "c"].map(id => ({ id, title: id, url: "about:blank" }));
  component.activeTabId = "a";
  const buttons = component.tabs.map(({ id }) => {
    const button = new ElementFixture("button");
    button.dataset.tabId = id;
    button.setAttribute("aria-selected", String(id === "a"));
    button.setAttribute("tabindex", id === "a" ? "0" : "-1");
    button.scrollIntoView = options => { button.scrolled = options; };
    return button;
  });
  component.tabsHost = { querySelectorAll: () => buttons };
  return buttons;
}

test("Browser selection keeps existing buttons and changes only the two selected states", async () => {
  await withBrowser(async ({ component, controller, posted }) => {
    const buttons = strip(component);
    let renders = 0, registered;
    component.renderTabs = () => renders++;
    controller.register = () => { registered = component.activeTabId; };
    buttons[2].setAttribute = () => assert.fail("unrelated tab mutated");
    component.selectTab("b");
    assert.equal(renders, 0);
    assert.equal(registered, "b");
    assert.deepEqual(buttons.map(b => [b.getAttribute("aria-selected"), b.getAttribute("tabindex")]),
      [["false", "-1"], ["true", "0"], ["false", "-1"]]);
    assert.equal(buttons[1].scrolled.inline, "nearest");
    assert.deepEqual(posted.filter(p => p.action === "switch_tab").map(p => p.tabId), ["b"]);
    buttons.pop();
    component.selectTab("a");
    assert.equal(renders, 1);
  });
});

test("rapid switches publish and save only the final selection after the handler", async () => {
  await withBrowser(async ({ component, storage }) => {
    strip(component);
    const published = [];
    component._publishBrowserController = () => published.push(component.activeTabId);
    component.selectTab("b");
    component.selectTab("c");
    assert.deepEqual(published, []);
    assert.equal(storage.has("appmage.browser.session_owned"), false);
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.deepEqual(published, ["c"]);
    assert.equal(JSON.parse(storage.get("appmage.browser.session_owned")).activeTabId, "c");
  });
});

test("unload flushes the last switch once and private sessions remain off disk", async () => {
  for (const incognito of [false, true]) {
    await withBrowser(async ({ component, storage }) => {
      strip(component);
      let publishes = 0;
      component._publishBrowserController = () => publishes++;
      component.selectTab("b");
      assert.equal(publishes, 0);
      component._beforeUnload();
      assert.equal(publishes, 1);
      assert.equal(storage.has("appmage.browser.session_owned"), !incognito);
      await new Promise(resolve => setTimeout(resolve, 80));
      assert.equal(publishes, 1);
    }, { incognito });
  }
});

test("opening a tab commits immediately without a delayed duplicate", async () => {
  await withBrowser(async ({ component, storage }) => {
    let publishes = 0;
    component._publishBrowserController = () => publishes++;
    const tab = component.newTab({ url: "about:blank" });
    assert.equal(JSON.parse(storage.get("appmage.browser.session_owned")).activeTabId, tab.id);
    assert.equal(publishes, 1);
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.equal(publishes, 1);
  });
});
