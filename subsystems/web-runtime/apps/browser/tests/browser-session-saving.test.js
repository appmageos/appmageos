import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { withBrowser } from "./helpers/browser-component-fixture.js";

const saved = storage => [...storage.values()].filter(value => String(value).includes("\"activeTabId\"")).map(value => JSON.parse(value))[0];

async function browse(run, options) {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    await withBrowser(async context => {
      const { component } = context;
      component.tabs = [{ id: "a", title: "One", url: "https://example.org/1" }];
      component.activeTabId = "a";
      await run({ ...context, move: url => component.bus.emit("tab:url", { tabId: "a", url }) });
    }, options);
  } finally { mock.timers.reset(); }
}

test("the saved session follows the pages, not only tab changes, and is written once for a run of redirects", () => browse(({ component, storage, move }) => {
  let writes = 0;
  const set = component.profileStorage.setItem.bind(component.profileStorage);
  component.profileStorage.setItem = (key, value) => { if (key === "appmage.browser.session_owned") writes++; return set(key, value); };
  move("https://example.org/2"); move("https://example.org/3");
  assert.equal(writes, 0);
  mock.timers.tick(2000);
  assert.equal(writes, 1);
  assert.equal(saved(storage).tabs[0].url, "https://example.org/3");
}));

test("closing the window at once still saves the last page", () => browse(({ component, storage, move }) => {
  move("https://example.org/4");
  component._beforeUnload();
  assert.equal(saved(storage).tabs[0].url, "https://example.org/4");
}));

test("a private window saves no session", () => browse(({ storage, move }) => {
  move("https://example.org/5");
  mock.timers.tick(5000);
  assert.equal(saved(storage), undefined);
}, { incognito: true }));
