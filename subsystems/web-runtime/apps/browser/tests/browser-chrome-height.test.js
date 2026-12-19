import test from "node:test";
import assert from "node:assert/strict";
import { withBrowser } from "./helpers/browser-component-fixture.js";

test("the last visible border controls page placement in logical pixels", async () => {
  await withBrowser(async ({component,posted}) => {
    let toolbarBottom = 96.6875;
    const toolbar = { getBoundingClientRect: () => ({bottom:toolbarBottom}) };
    const bookmarks = { hidden:false, getBoundingClientRect: () => ({bottom:toolbarBottom + 28}) };
    component.toolbarComponent = {};
    component.toolbarComponent.container = toolbar;
    component.bookmarksBarComponent.container = bookmarks;
    const heights = () => posted.filter(p => p.action === "set_chrome_height").map(p => p.height);
    component._updateBaseHeight();
    component._updateBaseHeight();
    assert.deepEqual(heights(), [125]);
    bookmarks.hidden = true;
    component._updateBaseHeight();
    assert.deepEqual(heights(), [125,97]);
    toolbarBottom = 79;
    component._updateBaseHeight();
    assert.equal(component._getBaseHeight(),79);
    toolbarBottom = 0;
    component._updateBaseHeight();
    assert.deepEqual(heights(),[125,97,79]);
  });
});

test("resize observer updates after attachment and disconnects on destruction", async () => {
  let callback, disconnected = false;
  const previous = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class {
    constructor(fn){callback=fn}
    observe() {}
    disconnect(){disconnected=true}
  };
  try {
    await withBrowser(async ({component, posted}) => {
      let bottom = 0;
      component.toolbarComponent = {};
      component.toolbarComponent.container = {getBoundingClientRect:()=>({bottom})};
      component.bookmarksBarComponent.container = {hidden:true};
      component._observeChromeHeight();
      bottom = 84;
      callback();
      assert.equal(posted.findLast(p=>p.action==="set_chrome_height")?.height,84);
    });
    assert.ok(disconnected);
  } finally {globalThis.ResizeObserver = previous}
});

test("attachment sends the first height before WebKit delivers a resize", async () => {
  let attached, resized, stopped = false;
  const oldMutation = globalThis.MutationObserver;
  const oldResize = globalThis.ResizeObserver;
  globalThis.MutationObserver = class {
    constructor(fn) { attached = fn; }
    observe() {}
    disconnect() { stopped = true; }
  };
  globalThis.ResizeObserver = class {
    constructor(fn) { resized = fn; }
    observe() {}
    disconnect() {}
  };
  try {
    await withBrowser(async ({ component, posted }) => {
      const root = { isConnected: false, ownerDocument: {} };
      component.container = root;
      component.toolbarComponent = { container: { getBoundingClientRect: () => ({ bottom: root.isConnected ? 97 : 0 }) } };
      const bar = { hidden: false, getBoundingClientRect: () => ({ bottom: root.isConnected ? 125 : 0 }) };
      component.bookmarksBarComponent.container = bar;
      component._observeChromeHeight();
      root.isConnected = true;
      attached();
      assert.ok(stopped);
      const heights = () => posted.filter(p => p.action === "set_chrome_height").map(p => p.height);
      assert.deepEqual(heights(), [125]);
      bar.hidden = true;
      component._updateBaseHeight();
      resized();
      assert.deepEqual(heights(), [125, 97]);
    });
  } finally {
    globalThis.MutationObserver = oldMutation;
    globalThis.ResizeObserver = oldResize;
  }
});
