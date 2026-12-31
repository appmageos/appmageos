// First-run spec §2: the network is connected but the internet can't be reached. The panel's network icon says it by a
// mark, a tooltip and to a screen reader; Quick Settings says it in a line. Only the one connectivity signal decides.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { QuickSettingsApplet as Applet } from "../src/client/components/applets/QuickSettingsApplet.js";
import { OsQuickSettings } from "../src/client/components/overlays/OsQuickSettings.js";

function networkIcon(controls) {
  const applet = Object.create(Applet.prototype), root = { innerHTML: "" };
  applet.t = (key) => key;
  applet.element = { querySelector: () => root };
  applet.updateIndicators({ volume: 50, ...controls });
  return root.innerHTML.match(/<i class="bi [^"]*(?:ethernet|wifi)[^>]*>/u)?.[0] || "";
}

test("the panel's icon: marked, and said to a screen reader, for a cable and for Wi-Fi", () => {
  for (const link of [{ wiredConnected: true }, { wifiAvailable: true, wifiStatus: { connected: true, ssid: "Home", signal: 80 } }]) {
    const icon = networkIcon({ ...link, connectivity: { state: "unavailable" } });
    assert.match(icon, /os-net-no-internet/u);
    assert.match(icon, /role="img"[^>]*aria-label="[^"]*No internet"/u);
    assert.match(networkIcon({ ...link, connectivity: { state: "blocked" } }), /os-net-sign-in[^>]*aria-label="[^"]*Sign in to this network"/u);
    for (const state of ["available", "degraded", "unknown", undefined]) assert.doesNotMatch(networkIcon({ ...link, connectivity: { state } }), /os-net-|No internet/u);
  }
});

test("the mark is a sign on the icon, not only a colour", async () => {
  const css = await readFile(new URL("../../system-ui-server/src/client/assets/themes.css", import.meta.url), "utf8");
  assert.match(css, /\[data-system-indicators\] :is\(\.os-net-no-internet, \.os-net-sign-in\)::after \{\s*content: "!"/u);
});

test("Quick Settings says it while connected, and only then", () => {
  const quick = Object.create(OsQuickSettings.prototype), hidden = {};
  quick.container = { querySelector: (id) => ({ classList: { toggle: (_name, on) => { hidden[id] = on; } } }) };
  const shown = (controls) => { quick.applyNetworkSignIn(controls); return hidden["#quick-no-internet"] === false; };
  assert.equal(shown({ wiredConnected: true, connectivity: { state: "unavailable" } }), true);
  assert.equal(shown({ wifiStatus: { connected: true }, connectivity: { state: "unavailable" } }), true);
  assert.equal(shown({ wiredConnected: false, connectivity: { state: "unavailable" } }), false, "not connected at all: the network tile says so");
  for (const state of ["available", "degraded", "blocked", "unknown"]) assert.equal(shown({ wiredConnected: true, connectivity: { state } }), false, state);
  assert.match(OsQuickSettings.prototype.render.toString(), /id="quick-no-internet" role="status"/u);
});
