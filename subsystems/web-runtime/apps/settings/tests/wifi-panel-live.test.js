// Settings › Wi-Fi follows the join live (): the row being joined says
// "Connecting…", the header says "Connecting to <name>…" and then "Wrong password for <name>.",
// redrawn on NetworkService's "system-controls-changed" (type "wifi-link") without leaving the page.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { ownGlobals } from "./helpers/own-globals.js";

ownGlobals({ window: globalThis, document: { activeElement: null } });
const { default: WifiPanel } = await import("../src/client/components/panels/WifiPanel.js");

const fill = (key, values = {}) => String(key).replace(/\{(\w+)\}/gu, (_m, name) => values[name] ?? "");
const networks = [{ ssid: "Cafe", signal: 80, secured: true, known: false }, { ssid: "Home", signal: 50, secured: true, known: true }];

function fakeShell(statuses) {
  const socket = new EventEmitter();
  const calls = [];
  return {
    socket, calls,
    appClient: { socket },
    t: fill,
    log: { warn() {}, info() {}, debug() {} },
    rpc: async (method, params) => {
      calls.push([method, params]);
      if (method === "SystemRpc.getWifiStatus") return statuses.length > 1 ? statuses.shift() : statuses[0];
      if (method === "SystemRpc.scanWifiNetworks") return networks;
      return {};
    },
  };
}

function fakeContainer() {
  const summary = { textContent: "" };
  const list = { innerHTML: "", querySelectorAll: () => [] };
  return {
    innerHTML: "", summary, list,
    querySelector(sel) {
      if (sel === "[data-wifi-summary]") return summary;
      if (sel === '[data-testid="wifi-network-list"]') return list;
      return null;
    },
    querySelectorAll: () => [],
  };
}

test("the page says which network is being joined, and redraws on the link event", async () => {
  const shell = fakeShell([
    { available: true, enabled: true, connected: false, connecting: true, connectingSsid: "Cafe" },
    { available: true, enabled: true, connected: false, failure: { ssid: "Cafe", problem: "wrong-password", at: Date.now() } },
  ]);
  const panel = new WifiPanel();
  const container = fakeContainer();
  await panel.render(shell, container);
  assert.match(container.innerHTML, /data-wifi-summary[^>]*>Connecting to Cafe…</u);
  assert.match(container.innerHTML, /class="settings-network-row\s+connecting" data-ssid="Cafe" aria-busy="true"/u);
  assert.match(container.innerHTML, /bi-wifi os-wifi-connecting/u);
  // NetworkService: the join failed. The page redraws itself from the state.
  shell.socket.emit("system-controls-changed", { type: "wifi-link", value: "disconnected", problem: "wrong-password" });
  await new Promise((resolve) => setTimeout(resolve, 450));
  assert.equal(container.summary.textContent, "Wrong password for Cafe.");
  assert.match(container.list.innerHTML, /role="alert">Wrong password for Cafe\.</u);
  panel.destroy();
  assert.equal(shell.socket.listenerCount("system-controls-changed"), 0, "leaving the page stops following");
});

test("a connected network is ticked from the state, not from a stale scan", async () => {
  const shell = fakeShell([{ available: true, enabled: true, connected: true, ssid: "Home", signal: 50 }]);
  const panel = new WifiPanel();
  const container = fakeContainer();
  await panel.render(shell, container);
  assert.match(container.innerHTML, /settings-network-row connected\s+" data-ssid="Home"/u);
  assert.doesNotMatch(container.innerHTML, /settings-network-row connected\s+" data-ssid="Cafe"/u);
  panel.destroy();
});

test("a Wi-Fi state that could not be read is not shown as no adapter or Wi-Fi off", async () => {
  const shell = fakeShell([{}]);
  shell.rpc = async () => { throw new Error("socket closed"); };
  const panel = new WifiPanel();
  const container = fakeContainer();
  await panel.render(shell, container);
  assert.match(container.innerHTML, /The Wi-Fi networks could not be read\. Try again\./u);
  assert.doesNotMatch(container.innerHTML, /No wireless adapter detected|Wi-Fi is turned off/u);
  panel.destroy();
});
