// The panel's camera indicator -- green camera with the apps using it; clicking it opens
// privacy settings; it goes away when the camera is released.
import test from "node:test";
import assert from "node:assert/strict";
import { QuickSettingsApplet } from "../src/client/components/applets/QuickSettingsApplet.js";

globalThis.window ??= globalThis;

function applet() {
  const host = { innerHTML: "" };
  const a = new QuickSettingsApplet({ panel: {}, appClient: {} });
  a.element = { querySelector: (sel) => (sel === "[data-system-indicators]" ? host : null) };
  return { a, host };
}

test("a camera in use shows the indicator with the app names; released, it goes away", () => {
  const { a, host } = applet();
  a.update("camera-privacy", { cameraInUse: true, cameraUsers: [{ app: "Firefox", pid: 1 }, { app: "Firefox", pid: 2 }, { app: "cheese", pid: 3 }] });
  assert.match(host.innerHTML, /os-camera-privacy-indicator/u);
  assert.match(host.innerHTML, /data-camera-indicator/u);
  assert.match(host.innerHTML, /Camera in use: Firefox, cheese/u);
  a.update("camera-privacy", { cameraInUse: false, cameraUsers: [] });
  assert.doesNotMatch(host.innerHTML, /os-camera-privacy-indicator/u);
});

test("an unnamed user is still shown, and app names are escaped", () => {
  const { a, host } = applet();
  a.update("camera-privacy", { cameraInUse: true, cameraUsers: [{ app: null }] });
  assert.match(host.innerHTML, /Camera in use: Another application/u);
  a.update("camera-privacy", { cameraInUse: true, cameraUsers: [{ app: "<b>x\"" }] });
  assert.doesNotMatch(host.innerHTML, /<b>x/u);
});

test("clicking the camera indicator opens privacy settings", async () => {
  const { a } = applet();
  const calls = [];
  a.rpc = async (method, params) => { calls.push([method, params]); return {}; };
  a.openPrivacySettings();
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(calls, [["DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Settings", tab: "security" }]]);
});
