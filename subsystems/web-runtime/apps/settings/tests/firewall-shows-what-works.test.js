// The firewall page shows whether the computer filters now, not what is stored: rules that were chosen but are not in force
// are "Not protected", the switch is off, and saving something else never makes that the person's choice.
import test from "node:test";
import assert from "node:assert/strict";
import { ownGlobals } from "./helpers/own-globals.js";
import { countingShell, fakeContainer, fakeElement } from "./helpers/panel-harness.js";

let page = null;
ownGlobals({ window: {}, document: { querySelector: () => page, createElement: () => fakeContainer(), body: { appendChild() {} } } });
const { default: FirewallPanel } = await import("../src/client/components/panels/FirewallPanel.js");

async function open(states, { refuse = false } = {}) {
  const sent = [];
  const panel = new FirewallPanel();
  const shell = countingShell({ rpc: async (method, input) => {
    if (method === "FirewallRpc.getPolicy") return states.length > 1 ? states.shift() : states[0];
    if (method === "FirewallRpc.configure") { sent.push(input); if (refuse) throw new Error("nft"); }
    return { available: false };
  } });
  shell.t = (key) => key;
  page = fakeContainer();
  await panel.render(shell, page);
  return { panel, shell, sent, html: page.innerHTML };
}
const stored = (enabled, inForce) => ({ enabled, inForce, workloads: [], supernet: {}, customRules: [] });

test("what the switch and the badge show for every state", () => {
  const seen = (enabled, inForce) => { const { on, badge } = FirewallPanel.protection({ enabled, inForce }); return [on, badge]; };
  assert.deepEqual([seen(true, true), seen(true, false), seen(true, null), seen(true, undefined), seen(false, false), seen(false, true)],
    [[true, "Active"], [false, "Not protected"], [true, "Not checked"], [true, "Not checked"], [false, "Disabled"], [true, "Active"]]);
});

test("a firewall that is chosen but not in force: the page says so, with the switch off", async () => {
  const { html } = await open([stored(true, false)]);
  assert.match(html, /bg-danger" id="fw-status-badge"[\s\S]*Not protected/u);
  assert.match(html, /class="fw-toggle-btn active block" data-val="false"/u);
  assert.match(html, /this computer is not protected/u);
});

test("saving a rule while it does not work keeps the firewall chosen, and a save that does not help is not called saved", async () => {
  const { panel, shell, sent } = await open([stored(true, false)]);
  await assert.rejects(panel.save(shell), /this computer is not protected/u);
  assert.equal(sent[0].enabled, true);
  assert.equal("inForce" in sent[0], false);
});

test("it works again after the save: the page shows it", async () => {
  const { panel, shell } = await open([stored(true, false), stored(true, true)]);
  assert.deepEqual(await panel.save(shell), { success: true });
  assert.equal(FirewallPanel.protection(panel.policy).badge, "Active");
});

test("a refused change shows what still works", async () => {
  const { panel, shell } = await open([stored(true, true)], { refuse: true });
  await assert.rejects(panel.save(shell), /nft/u);
  assert.equal(FirewallPanel.protection(panel.policy).on, true);
});
