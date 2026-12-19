// While Wi-Fi connects there was no feedback, and a wrong password failed
// silently. The panel's network icon and the Quick Settings tile now follow NetworkService's state
// (SystemRpc.getWifiStatus connecting / failure, redrawn on "system-controls-changed"): an
// animated icon and "Connecting to <name>…", then "Wrong password for <name>." when it fails.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { QuickSettingsApplet } from "../src/client/components/applets/QuickSettingsApplet.js";
import { OsQuickSettings } from "../src/client/components/overlays/OsQuickSettings.js";

globalThis.window ??= globalThis;

function applet() {
  const host = { innerHTML: "" };
  const a = new QuickSettingsApplet({ panel: {}, appClient: {} });
  a.element = { querySelector: (sel) => (sel === "[data-system-indicators]" ? host : null) };
  a.t = (key, values = {}) => String(key).replace(/\{(\w+)\}/gu, (_m, name) => values[name] ?? "");
  return { a, host };
}

const base = { wifiAvailable: true, wifi: true, volume: 50 };

test("the panel icon pulses while connecting and names the network", () => {
  const { a, host } = applet();
  a.update("hardware", { ...base, wifiStatus: { available: true, enabled: true, connected: false, connecting: true, connectingSsid: "Cafe" } });
  assert.match(host.innerHTML, /class="bi bi-wifi os-wifi-connecting"/u);
  assert.match(host.innerHTML, /title="Connecting to Cafe…"/u);
  a.update("hardware", { ...base, wifiStatus: { available: true, enabled: true, connected: true, ssid: "Cafe", signal: 80 } });
  assert.doesNotMatch(host.innerHTML, /os-wifi-connecting/u);
  assert.match(host.innerHTML, /os-wifi-connected/u);
});

test("a failed join is the disconnected icon's description, not silence", () => {
  const { a, host } = applet();
  a.update("hardware", { ...base, wifiStatus: { available: true, enabled: true, connected: false, failure: { ssid: "Cafe", problem: "wrong-password", at: Date.now() } } });
  assert.match(host.innerHTML, /os-wifi-disconnected" title="Wrong password for Cafe\."/u);
});

test("the Quick Settings tile says Connecting to <name>… and then the reason", () => {
  const qs = Object.create(OsQuickSettings.prototype);
  qs.t = (key, values = {}) => String(key).replace(/\{(\w+)\}/gu, (_m, name) => values[name] ?? "");
  const connecting = { wifi: true, wifiStatus: { available: true, enabled: true, connecting: true, connectingSsid: "Cafe" } };
  assert.equal(qs.wifiSubtitle(connecting), "Connecting to Cafe…");
  assert.equal(qs.wifiSignalIconClass(connecting.wifiStatus), "bi-wifi os-wifi-connecting");
  const failed = { wifi: true, wifiStatus: { available: true, enabled: true, failure: { ssid: "Cafe", problem: "timeout", at: Date.now() } } };
  assert.match(qs.wifiSubtitle(failed), /^Connecting to Cafe took longer than 30 seconds/u);
  const connected = { wifi: true, wifiStatus: { available: true, enabled: true, connected: true, ssid: "Cafe", signal: 70 }, connectivity: { state: "available" } };
  assert.equal(qs.wifiSubtitle(connected), "Cafe");
});

test("reduced motion: the animation stops and a still connecting glyph remains", async () => {
  const css = await readFile(new URL("../../system-ui-server/src/client/assets/themes.css", import.meta.url), "utf8");
  assert.match(css, /\.os-wifi-connecting \{[^}]*animation: os-wifi-connecting/u);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{\s*\.os-wifi-connecting::after \{\s*content: "\\2026"/u);
  assert.match(css, /:root\[data-reduced-motion="true"\] \.os-wifi-connecting::after/u);
});
