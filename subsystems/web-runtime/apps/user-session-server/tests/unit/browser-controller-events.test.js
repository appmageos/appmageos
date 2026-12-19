import test from "node:test";
import assert from "node:assert/strict";

import { browserControllerResult, browserControllerSnapshot } from "../../src/session/main.js";

test("browser controller snapshots accept bounded tab lifecycle state", () => {
  assert.equal(browserControllerSnapshot({
    windowInstanceId: "browser-1",
    activeTabId: "tab-1",
    tabs: [{ id: "tab-1", title: "AppMageOS", url: "https://os.appmage.online", discarded: false }]
  }), true);
  assert.equal(browserControllerSnapshot({ windowInstanceId: "w", tabs: [], controllerProof: {} }), false);
  assert.equal(browserControllerSnapshot({ windowInstanceId: "", tabs: [] }), false);
  assert.equal(browserControllerSnapshot({ windowInstanceId: "browser-1", tabs: Array.from({ length: 257 }, (_, index) => ({ id: `tab-${index}` })) }), false);
  assert.equal(browserControllerSnapshot({ windowInstanceId: "browser-1", tabs: [{ id: "tab-1", url: "x".repeat(32 * 1024 + 1) }] }), false);
});

test("browser controller command results remain bounded and correlated", () => {
  assert.equal(browserControllerResult({ requestId: "request-1", ok: true, result: null }), true);
  assert.equal(browserControllerResult({ requestId: "", ok: true }), false);
  assert.equal(browserControllerResult({ requestId: "request-1", ok: false, error: { message: "failed" } }), true);
});
