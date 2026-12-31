// The firewall filters ports. Settings offered to block one application's Internet, saved that rule and showed it as active,
// and nothing was ever blocked. The choice is gone; a saved rule says that it doesn't work.
import test from "node:test";
import assert from "node:assert/strict";
import { ownGlobals } from "./helpers/own-globals.js";
import { countingShell, fakeContainer, fakeElement } from "./helpers/panel-harness.js";
import { getRpcMethods } from "../../user-session-server/src/runtime-kit/index.js";

let modal;
const body = { appendChild(element) { modal = element; } };
ownGlobals({ window: {}, document: { querySelector: () => null, createElement: () => Object.assign(fakeContainer(), { style: {} }), body } });
const { default: FirewallPanel } = await import("../src/client/components/panels/FirewallPanel.js");
const { default: FirewallRpc } = await import("../../system-ui-server/src/server/rpc/FirewallRpc.js");

const SAVED = [
  { id: "a", name: "No curl", type: "process", process: "curl", port: null, action: "drop", enabled: true },
  { id: "b", name: "Web", type: "port", direction: "inbound", protocol: "tcp", port: 8080, action: "accept", enabled: true },
  { id: "c", name: "No number", type: "port", port: null, action: "drop", enabled: true }
];

async function build() {
  const panel = new FirewallPanel();
  panel.t = (key) => key;
  const shell = countingShell({ rpc: async (method) => (method === "FirewallRpc.getPolicy" ? { enabled: true, workloads: [], supernet: {}, customRules: SAVED } : { available: false }) });
  const container = fakeContainer();
  await panel.render(shell, container);
  panel.renderRulesList(shell, container);
  return { panel, shell, container, list: container.querySelector("#fw-custom-rules-container").innerHTML };
}

test("a saved application rule says it never worked, can be deleted, and can't be switched on", async () => {
  const { panel, list } = await build();
  assert.equal(list.match(/Not working/g).length, 2, "the application rule and the port rule without a port");
  assert.match(list, /No curl[\s\S]*never blocked anything/);
  assert.equal(list.match(/fw-custom-rule-toggle-group/g).length, 1);
  assert.equal(list.match(/btn-delete-custom-rule/g).length, 3);
  assert.deepEqual(panel.customRules.map(rule => rule.enabled), [false, true, false]);
});

test("adding a rule offers ports only, and needs the port", async () => {
  const { panel, shell, container } = await build();
  panel.showAddRuleModal(shell, container);
  assert.doesNotMatch(modal.innerHTML, /process|Application|fw-rule-type/);
  assert.match(modal.innerHTML, /name="port" required/);
  assert.doesNotMatch(container.innerHTML, /stop an app from using the Internet/);
});

test("the service refuses an active rule that can't filter, and keeps a switched-off one", () => {
  try { new FirewallRpc({}, { getService: async () => null }); } catch { /* the metadata is registered before any use */ }
  const { schema } = getRpcMethods(FirewallRpc).get("configure");
  const parse = (rule) => schema.safeParse({ customRules: [rule] }).success;
  assert.equal(parse(SAVED[0]), false);
  assert.equal(parse({ ...SAVED[0], enabled: false }), true);
  assert.equal(parse(SAVED[1]), true);
  assert.equal(parse(SAVED[2]), false);
});

const zone = (name, hostAccess) => ({ zone: name, interfaces: [], hostAccess, lanAccess: true, internetAccess: true });
async function zones(workloads) {
  const panel = new FirewallPanel();
  panel.t = (key) => key;
  const saved = [];
  const shell = countingShell({ rpc: async (method, payload) => {
    if (method === "FirewallRpc.configure") saved.push(payload);
    return method === "FirewallRpc.getPolicy" ? { enabled: true, workloads, supernet: {}, customRules: [] } : { available: false };
  } });
  const container = fakeContainer();
  await panel.render(shell, container);
  const shown = Object.fromEntries([...container.innerHTML.matchAll(/data-zone="([\w-]+)" data-field="hostAccess">([\s\S]*?)<\/div>/g)]
    .map(([, name, group]) => [name, /fw-toggle-btn active[^>]*data-val="true"/.test(group)]));
  return { panel, shell, saved, shown, container };
}

test("virtual machines and Android are kept from this computer unless someone allows it", async () => {
  const standard = [zone("container", true), zone("virtual-machine", false), zone("android", false)];
  for (const workloads of [[], standard]) {
    const { panel, container } = await zones(workloads);
    assert.equal(panel.isCustomWorkloads, false);
    assert.match(container.innerHTML, /but no services on this computer/);
  }
  const { panel, shown } = await zones([zone("container", true), zone("virtual-machine", true), zone("android", false)]);
  assert.equal(panel.isCustomWorkloads, true, "a choice is shown as one");
  assert.deepEqual(shown, { container: true, "virtual-machine": true, android: false });
  const old = await zones([zone("container", false), zone("incus", true), zone("virtual-machine", false)]);
  assert.deepEqual(old.shown, { container: false, "virtual-machine": false, android: false }, "the two older entries of virtual machines are one");
});

test("a save sends every kind with its bridges and the standard rules", async () => {
  const { panel, shell, saved } = await zones([]);
  document.querySelector = () => ({ querySelector: () => null, querySelectorAll: () => [] });
  await panel.save(shell);
  assert.deepEqual(saved[0].workloads.map(({ zone: name, interfaces, hostAccess }) => [name, interfaces, hostAccess]), [
    ["container", ["podman0", "cni0"], true], ["virtual-machine", ["incusbr0", "virbr0"], false], ["android", ["waydroid0"], false]]);
});
