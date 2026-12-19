import test from "node:test";
import assert from "node:assert/strict";
import { getDialerWindowState } from "../../desktop-shell/src/client/components/overlays/CallSurfaceOverlay.js";

test("call surface recognizes an active Dialer as the authoritative UI", () => {
  assert.deepEqual(getDialerWindowState([
    { appId: "org.appmage.Phone", running: true, active: true, minimized: false }
  ]), { open: true, active: true });
});

test("call surface distinguishes open background and minimized Dialer windows", () => {
  assert.deepEqual(getDialerWindowState([
    { appId: "org.appmage.Phone", running: true, active: false, minimized: false }
  ]), { open: true, active: false });
  assert.deepEqual(getDialerWindowState([
    { appId: "org.appmage.Phone", running: true, active: true, minimized: true }
  ]), { open: true, active: false });
});

test("call surface ignores unrelated and stopped windows", () => {
  assert.deepEqual(getDialerWindowState([
    { appId: "org.appmage.Settings", running: true, active: true },
    { appId: "org.appmage.Phone", running: false, active: true }
  ]), { open: false, active: false });
});
