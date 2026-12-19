import test from "node:test";
import assert from "node:assert/strict";
import { withBrowser } from "./helpers/browser-component-fixture.js";
import { OsBrowserOmnibox } from "../src/client/components/OsBrowserOmnibox.js";
import { OsBrowserBus } from "../src/client/OsBrowserBus.js";

test("only the top matching public HTTPS history origin is hinted, with a bounded rate", async () => withBrowser(async ({component}) => {
  const calls = [];
  const bus = Object.assign(Object.create(OsBrowserBus.prototype), {
    _listeners: new Map(),
    send: (...args) => calls.push(args)
  });
  document.addEventListener = () => {};
  let url = "https://example.org/private?secret=1#ignored";
  const box = await component.initializeChild(new OsBrowserOmnibox({
    bus, activeTabId: "one", isIncognito: false,
    historyStore: {search: () => [{url, title: "test"}]}
  }));
  await box.render();
  box.suggestionsPopover.replaceChildren = () => {};
  const input = value => box._handleOmniboxInput(value);
  for (const text of ["ex", "test", "example org", "https://", "http://exa"]) input(text);
  assert.equal(calls.length, 0);
  input("exa");
  input("exam");
  assert.deepEqual(calls, [["hint_origin", {tabId:"one", origin:"https://example.org"}]]);
  for (const prefix of ["two", "three", "four"]) {
    url = "https://" + prefix + ".example/";
    input(prefix);
  }
  assert.equal(calls.length, 3);
}));

test("private windows, credentials, unrelated matches and non-HTTPS suggestions never hint", () => {
  const calls = [];
  const box = Object.assign(Object.create(OsBrowserOmnibox.prototype), {
    activeTabId: "one", bus: {hintOrigin: (...a) => calls.push(a)}, isIncognito: false
  });
  const suggest = (value, type = "history") => box._hintHistoryOrigin("exa", {type,value});
  for (const value of ["http://example.org", "https://user:pw@example.org", "https://other.test/exa", "invalid"]) suggest(value);
  suggest("https://example.org", "bookmark");
  box.isIncognito = true;
  suggest("https://example.org");
  assert.deepEqual(calls, []);
});
