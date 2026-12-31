// Network, Wi-Fi and Bluetooth: what couldn't be read is never shown as "nothing there", and a
// change that failed is said.
import { ownGlobals } from "./helpers/own-globals.js";
import test from "node:test";
import assert from "node:assert/strict";
import { countingShell, fakeContainer } from "./helpers/panel-harness.js";

ownGlobals({ window: globalThis, document: { activeElement: null } });
const { default: NetworkPanel } = await import("../src/client/components/panels/NetworkPanel.js");
const { default: WifiPanel } = await import("../src/client/components/panels/WifiPanel.js");
const { default: BluetoothPanel } = await import("../src/client/components/panels/BluetoothPanel.js");

const shellWith = (answers) => {
  const alerts = [], calls = [];
  const shell = countingShell({ alerts, calls, alertDialog: async (text) => { alerts.push(text); },
    rpc: async (method, params) => { calls.push([method, params]); const answer = answers[method]; if (answer instanceof Error) throw answer; return typeof answer === "function" ? answer(params) : answer ?? {}; } });
  return shell;
};
const broken = () => new Error("socket closed");
const wired = (operationalState, extra = {}) => ({ name: "enp1s0", type: "ether", operationalState, address: "", gateway: "", dns: "", dhcp: true, ...extra });

test("Network: a read that fails is the page's error, not 'No wired adapter detected'", async () => {
  await assert.rejects(new NetworkPanel().render(shellWith({ "SystemRpc.getNetworkInterfaces": broken() }), fakeContainer()));
});

test("Network: the state of a cable is said in words, never in networkd's own", async () => {
  for (const [state, words] of [["routable", "Connected"], ["no-carrier", "Cable unplugged"], ["off", "Turned off"], ["degraded", "Connected, but without a network address"], ["carrier", "Connected, but without a network address"], ["dormant", "Not connected"], [undefined, "Not connected"]]) {
    const container = fakeContainer();
    await new NetworkPanel().render(shellWith({ "SystemRpc.getNetworkInterfaces": [wired(state)] }), container);
    assert.ok(container.innerHTML.includes(`<small>${words}</small>`), `${state}: ${container.innerHTML.match(/<small>.*?<\/small>/u)?.[0]}`);
  }
});

test("Network: details that can't be read are said", async () => {
  const shell = shellWith({ "SystemRpc.getNetworkInterfaces": broken() }), container = fakeContainer();
  await new NetworkPanel().bindEvents(shell, container);
  await container.querySelector("[data-interface]").fire("click");
  assert.deepEqual(shell.alerts, ["The connection details couldn't be read. Try again."]);
});

test("Wi-Fi: saved networks that can't be read are not 'No saved networks'", async () => {
  const shell = shellWith({ "SystemRpc.getKnownWifiNetworks": broken() }), container = fakeContainer();
  await new WifiPanel().showSaved(shell, container);
  assert.deepEqual(shell.alerts, ["The saved networks couldn't be read. Try again."]);
  assert.doesNotMatch(container.querySelector(".settings-device-list").innerHTML, /No saved networks/u);
});

test("Wi-Fi: automatic connection that wasn't changed goes back and says so", async () => {
  const shell = shellWith({ "SystemRpc.getKnownWifiNetworks": [{ ssid: "Home", autoConnect: false }], "SystemRpc.setWifiAutoConnect": broken() });
  const container = fakeContainer();
  await new WifiPanel().showSaved(shell, container);
  const toggle = container.querySelector("[data-auto-ssid]");
  toggle.checked = true;
  await toggle.fire("change");
  assert.equal(toggle.checked, false);
  assert.deepEqual(shell.alerts, ["Couldn't change the Wi-Fi connection. Try again."]);
});

test("Bluetooth: a state that can't be read is the page's error, not 'no adapter' or 'turned off'", async () => {
  const good = { available: true, enabled: true };
  for (const answers of [
    { "SystemRpc.getBluetoothStatus": broken(), "SystemRpc.getBluetoothDevices": [] },
    { "SystemRpc.getBluetoothStatus": good, "SystemRpc.getBluetoothDevices": broken() },
    { "SystemRpc.getBluetoothStatus": { available: true, enabled: false, error: "timeout" }, "SystemRpc.getBluetoothDevices": [] },
  ]) await assert.rejects(new BluetoothPanel().render(shellWith(answers), fakeContainer()));
});

test("Bluetooth: a search that didn't start is said, and nothing claims that others can see this computer", async () => {
  const shell = shellWith({ "SystemRpc.getBluetoothStatus": { available: true, enabled: true }, "SystemRpc.getBluetoothDevices": [], "SystemRpc.startBluetoothDiscovery": broken() });
  const panel = new BluetoothPanel(), container = fakeContainer();
  await panel.render(shell, container);
  await panel.refresh(shell, container);
  clearTimeout(panel.refreshTimer);
  assert.match(container.innerHTML, /The search for devices didn't start\. Search again\./u);
  assert.doesNotMatch(container.innerHTML, /Searching|Visible as this computer/u);
});
