// An app window's own side of mini mode -- it resizes itself, asks the compositor to
// stack and place it, grows for the Assistant's approval card, and follows a mode the compositor set.
import test from "node:test";
import assert from "node:assert/strict";

const posted = [];
globalThis.window = globalThis.window || globalThis;
window.innerWidth = 1000; window.innerHeight = 700;
window.webkit = { messageHandlers: { desktop: { postMessage: (m) => posted.push(JSON.parse(m)) } } };
window.dispatchEvent = window.dispatchEvent || (() => true);
globalThis.CustomEvent = globalThis.CustomEvent || class { constructor(type, init) { this.type = type; this.detail = init?.detail; } };
window.Logger = class { warn() {} info() {} };
const { WindowModeControl } = await import("../src/client/components/app-shell/WindowModeControl.js");

function control() {
  const rpcs = [];
  const attrs = {};
  const changes = [];
  const c = new WindowModeControl({ appId: "org.appmage.Agent", windowInstanceId: "singleton-org.appmage.Agent", mini: { width: 360, height: 250 },
    rpc: async (m, p) => rpcs.push([m, p]), root: { setAttribute: (k, v) => (attrs[k] = v) }, onChange: (m) => changes.push(m) });
  return { c, rpcs, attrs, changes };
}

test("mini resizes the window itself, then asks for stacking and placement; normal goes back", async () => {
  posted.length = 0;
  const { c, rpcs, attrs } = control();
  await c.set("mini");
  assert.deepEqual(posted.at(-1).properties, { width: 360, height: 250 });
  assert.equal(attrs["data-window-mode"], "mini");
  assert.deepEqual(rpcs.at(-1), ["DesktopWindowRpc.setWindowMode", { windowInstanceId: "singleton-org.appmage.Agent", mode: "mini", appId: "org.appmage.Agent", width: 360, height: 250 }]);
  await c.set("normal");
  assert.deepEqual(posted.at(-1).properties, { width: 1000, height: 700 });
  assert.equal(rpcs.at(-1)[1].mode, "normal");
});

test("growing for an approval only while mini", async () => {
  posted.length = 0;
  const { c, rpcs } = control();
  await c.resize({ width: 360, height: 400 });
  assert.equal(posted.length, 0, "not mini: nothing moves");
  await c.set("mini");
  await c.resize({ width: 360, height: 400 });
  assert.deepEqual(posted.at(-1).properties, { width: 360, height: 400 });
  assert.equal(rpcs.at(-1)[1].height, 400);
});

test("a mode the compositor set is followed without resizing or asking again", () => {
  posted.length = 0;
  const { c, rpcs, attrs, changes } = control();
  c.adopt("mini");
  assert.equal(c.mode, "mini");
  assert.equal(attrs["data-window-mode"], "mini");
  assert.deepEqual(changes, ["mini"]);
  assert.equal(posted.length + rpcs.length, 0);
  c.adopt("mini");
  assert.deepEqual(changes, ["mini"], "no repeat");
});

test("normal goes back to the window's real size, not the page's (no shrinking by the frame)", async () => {
  posted.length = 0;
  const c = new WindowModeControl({ appId: "org.appmage.Agent", windowInstanceId: "w", mini: { width: 360, height: 250 },
    rpc: async (m, p) => (p.mode === "mini" ? { ok: true, normalSize: { width: 1002, height: 702 } } : { ok: true }), root: null });
  await c.set("mini");
  await c.set("normal");
  assert.deepEqual(posted.at(-1).properties, { width: 1002, height: 702 });
});

test("going mini, the server records the real size before the window shrinks; its echo is not a second change", async () => {
  posted.length = 0;
  const changes = [];
  let resizedBeforeRpc = null;
  let c;
  c = new WindowModeControl({ appId: "org.appmage.Media", windowInstanceId: "w2", mini: { width: 480, height: 300 },
    rpc: async (m, p) => {
      if (p.mode === "mini") { resizedBeforeRpc = posted.length > 0; c.adopt("mini", { width: 1140, height: 760 }); return { normalSize: { width: 1140, height: 760 } }; }
      return {};
    }, root: null, onChange: (mode) => changes.push(mode) });
  await c.set("mini");
  assert.equal(resizedBeforeRpc, false, "the server saw the full-size window");
  assert.deepEqual(changes, ["mini"], "the server's echo did not change the mode a second time");
  await c.set("normal");
  assert.deepEqual(posted.at(-1).properties, { width: 1140, height: 760 });
});

test("a page that reloaded inside a mini window adopts the server's normal size", () => {
  const c = new WindowModeControl({ appId: "a", windowInstanceId: "w3", mini: { width: 360, height: 250 }, rpc: async () => ({}), root: null });
  c.adopt("mini", { width: 900, height: 600 });
  assert.equal(c.mode, "mini");
  assert.deepEqual(c.normal, { width: 900, height: 600 });
});

test("a window that opened straight into mini (wake word) expands to its normal size, not the card's", async () => {
  posted.length = 0;
  const saved = [window.innerWidth, window.innerHeight];
  window.innerWidth = 360; window.innerHeight = 250; // launched at the mini size
  const c = new WindowModeControl({ appId: "org.appmage.Agent", windowInstanceId: "singleton-org.appmage.Agent", mini: { width: 360, height: 250 }, normal: { width: 720, height: 680 },
    rpc: async () => ({ ok: true, normalSize: { width: 360, height: 250 } }), root: { setAttribute() {} } });
  await c.set("mini");
  await c.set("normal");
  assert.deepEqual(posted.at(-1).properties, { width: 720, height: 680 });
  [window.innerWidth, window.innerHeight] = saved;
});

// The server's "normal size" for a window that opened mini is the card's own size.
test("a card-sized normal size is not adopted; back to normal from outside, a card-sized window grows", () => {
  posted.length = 0;
  const saved = [window.innerWidth, window.innerHeight];
  window.innerWidth = 360; window.innerHeight = 250;
  const c = new WindowModeControl({ appId: "org.appmage.Agent", windowInstanceId: "w4", mini: { width: 360, height: 250 }, normal: { width: 720, height: 680 }, rpc: async () => ({}), root: null });
  c.adopt("mini", { width: 360, height: 250 });
  assert.deepEqual(c.normal, { width: 720, height: 680 });
  c.adopt("normal");
  assert.deepEqual(posted.at(-1)?.properties, { width: 720, height: 680 });
  [window.innerWidth, window.innerHeight] = saved;
});
