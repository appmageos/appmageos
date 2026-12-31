// Spec: app-spec.md "A failure never covers a working window".
import test from "node:test";
import assert from "node:assert/strict";
import { watchUnhandledFailures } from "../src/client/core/UnhandledFailures.js";
import { OsAppShellBase } from "../src/client/components/app-shell/OsAppShellBase.js";

function page() {
  const listeners = new Map();
  return { listeners, innerWidth: 1200, addEventListener: (type, run) => listeners.set(type, run), removeEventListener: (type, run) => { if (listeners.get(type) === run) listeners.delete(type); } };
}

test("only a window that never got ready is covered; every failure is logged", () => {
  const target = page(), logged = [], covered = [];
  let ready = false;
  const stop = watchUnhandledFailures({ target, log: { error: (_text, details) => logged.push(details) }, isReady: () => ready, cover: (message) => covered.push(message) });
  const fail = (text) => { target.listeners.get("unhandledrejection")({ reason: Object.assign(new Error(text), { code: "REFUSED" }) }); target.listeners.get("error")({ message: text }); };
  target.listeners.get("error")({ message: "ResizeObserver loop completed with undelivered notifications." });
  assert.deepEqual([covered, logged], [[], []]);
  fail("did not start");
  assert.deepEqual(covered, ["did not start", "did not start"]);
  ready = true;
  fail("one refused thing");
  assert.equal(covered.length, 2);
  assert.deepEqual(logged.map((entry) => entry.kind), ["rejection", "error", "rejection", "error"]);
  stop();
  assert.equal(target.listeners.size, 0);
});

test("a refused entry of a right-click menu is told to the person and never rejects; a cancelled one says nothing", async () => {
  const prior = { window: globalThis.window, location: globalThis.location };
  Object.assign(globalThis, { window: page(), location: { search: "" } });
  try {
    const toasts = [], app = Object.create(OsAppShellBase.prototype);
    Object.defineProperty(app, "log", { value: { warn() {} } });
    Object.assign(app, { config: { appId: "org.appmage.Files" }, t: (text) => text, appClient: { notifier: { toast: (text) => toasts.push(text) } },
      transients: { open: async () => ({ closed: Promise.resolve({ reason: "action", action: "go" }) }) } });
    const choose = (run) => app.openPointerMenu({ clientX: 1, clientY: 1 }, [{ label: "Compress", action: "go", _fn: run }]);
    assert.equal(await choose(async () => { throw Object.assign(new Error("/home/a raw"), { code: "EACCES" }); }), null);
    assert.deepEqual(toasts, ["The operation failed"]);
    assert.equal(await choose(async () => { throw Object.assign(new Error("no"), { code: "USER_CANCELLED" }); }), null);
    assert.equal(await choose(async () => "done"), "done");
    assert.equal(toasts.length, 1);
  } finally { Object.assign(globalThis, prior); }
});
