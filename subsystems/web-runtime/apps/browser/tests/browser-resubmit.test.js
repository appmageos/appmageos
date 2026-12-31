import test from "node:test";
import assert from "node:assert/strict";

const ask = async ({ active = "tab", result, fail, move = false }) => {
  const { confirmResubmission } = await import("../src/client/BrowserResubmission.js");
  const sent = [];
  const anchor = {};
  const app = {
    activeTabId: active, omniboxComponent: { securityBadge: anchor },
    bus: { respondResubmission: (...args) => sent.push(args) },
    async _openBrowserPanel(kind, options) {
      assert.equal(kind, "resubmit");
      assert.equal(options.anchorEl, anchor);
      assert.equal(options.keyboard, "exclusive", "Enter answers the question, not the page");
      assert.equal(options.dismissOnOutsideClick, true);
      assert.deepEqual(options.props, { origin: "https://example.org" });
      if (move) this.activeTabId = "other";
      if (fail) throw new Error("unavailable");
      return result ? { closed: Promise.resolve(result) } : null;
    }
  };
  await confirmResubmission(app, { tabId: "tab", requestId: "one", origin: "https://example.org", body: "omit" });
  return sent;
};

test("only explicit confirmation releases one pending resubmission", async () => {
  const result = { reason: "action", action: "resubmit" };
  assert.deepEqual(await ask({ result }), [["one", "tab", true]]);
  for (const opts of [{ result, move: true }, { result, active: "other" }, { fail: true }, {},
    { result: { reason: "dismissed", action: "resubmit" } }, { result: { reason: "action", action: "cancel" } }]) {
    assert.deepEqual(await ask(opts), [["one", "tab", false]]);
  }
});

test("synthetic clicks cannot authorize resubmission", async () => {
  const { FormResubmissionPanel } = await import("../src/client/components/panels/FormResubmissionPanel.js");
  const answers = [];
  const controls = [];
  const host = { t: text => text, finish: action => answers.push(action),
    container: { append() {} }, el(tag, cls, text) {
      const el = { textContent: text, append() {}, setAttribute() {},
        addEventListener(kind, cb) { this[kind] = cb; } };
      if (tag === "button") controls.push(el);
      return el;
    } };
  new FormResubmissionPanel(host).render({ origin: "https://example.org" });
  assert.deepEqual(controls.map(c => c.textContent), ["Cancel", "Resubmit"]);
  controls[1].click({ isTrusted: false });
  assert.deepEqual(answers, []);
  controls[1].click({ isTrusted: true });
  controls[0].click({ isTrusted: true });
  assert.deepEqual(answers, ["resubmit"]);
});

test("the Browser bus forwards a resubmission and echoes only its original decision IDs", async () => {
  const previous = globalThis.window;
  const listeners = new Map();
  const sent = [];
  globalThis.window = {
    addEventListener: (key, fn) => listeners.set(key, fn),
    removeEventListener: key => listeners.delete(key),
    webkit: { messageHandlers: { browser: { postMessage: value => sent.push(JSON.parse(value)) } } }
  };
  try {
    const { OsBrowserBus } = await import("../src/client/OsBrowserBus.js");
    const bus = new OsBrowserBus();
    bus.on("tab:resubmit", ({ requestId, tabId }) => bus.respondResubmission(requestId, tabId, false));
    listeners.get("tab:resubmit")({ detail: { requestId: "r", tabId: "t", origin: "https://example.org" } });
    assert.deepEqual(sent, [{ action: "respond_resubmission", requestId: "r", tabId: "t", allow: false }]);
    bus.destroy();
  } finally {
    globalThis.window = previous;
  }
});
