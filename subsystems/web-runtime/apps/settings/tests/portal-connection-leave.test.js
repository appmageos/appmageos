// Leaving an account (reported on a test laptop, 2026-12-08): the portal address was locked with "Log out in
// AppMage Account to change it", but that panel's Log out left the seat taken and Online Accounts
// had no Leave once signed out. The locked field now says "Leave the account first to change the
// portal" with Leave right there, and the joined/signed-in state in the same words as Online Accounts.
import test from "node:test";
import assert from "node:assert/strict";
import { ownGlobals } from "./helpers/own-globals.js";

ownGlobals({ document: undefined }); // each fakeDom() sets this file's document; put back when the file ends

function fakeDom() {
  const make = () => {
    const el = { _html: "", children: [], classList: { add() {}, remove() {} }, style: {}, listeners: {},
      set innerHTML(v) { this._html = String(v); }, get innerHTML() { return this._html; },
      appendChild(c) { this.children.push(c); c.parentElement = this; },
      addEventListener(type, fn) { this.listeners[type] = fn; },
      querySelector(sel) { const id = sel.startsWith("#") ? sel.slice(1) : null; if (!id || !this._html.includes(`id="${id}"`)) return null; return (this.nodes ||= {})[id] ||= make(); },
      querySelectorAll() { return []; } };
    return el;
  };
  globalThis.document = { createElement: make };
  return make;
}

const { default: PortalConnectionPanel } = await import("../src/client/components/panels/PortalConnectionPanel.js");

function shellWith(answers, calls) {
  return { elevationToken: "ELEV", t: (s, r) => String(s).replace(/\{(\w+)\}/g, (_, k) => r?.[k] ?? ""), log: { warn() {}, info() {} },
    destructiveDialog: async () => true,
    rpc: async (m, p, o) => { calls.push([m, p, o?.elevationToken || null]); return typeof answers[m] === "function" ? answers[m]() : answers[m]; } };
}

test("joined and signed out: the locked portal says how to unlock it, with Leave right there", async () => {
  const make = fakeDom();
  const calls = [];
  let joined = true;
  const shell = shellWith({
    "SupernetRpc.getStatus": () => ({ enrolled: joined, portalUrl: "http://os-dev.appmage.online:4035", isDefaultUrl: false }),
    "AppMageAccountRpc.accountState": () => (joined ? { ok: true, state: "joined-signed-out", account: "Omnix" } : { ok: true, state: "not-joined" }),
    "AppMageAccountRpc.releaseMachine": () => { joined = false; return { ok: true, released: true, portalNotified: true, problems: [] }; },
  }, calls);
  const panel = new PortalConnectionPanel();
  const container = make();
  await panel.render(shell, container);
  const root = container.children[0];
  assert.match(root.innerHTML, /This computer is joined to Omnix; you&#39;re signed out\./);
  assert.match(root.innerHTML, /Leave the account first to change the portal\./);
  assert.doesNotMatch(root.innerHTML, /Log out in AppMage Account/);
  assert.match(root.innerHTML, /id="pc-portal-url"[^>]*disabled/);
  const leave = root.querySelector("#pc-leave-btn");
  assert.ok(leave?.listeners.click, "Leave is wired");
  const out = await panel.leave(shell, root, leave);
  assert.equal(out.ok, true);
  assert.deepEqual(calls.find(([m]) => m === "AppMageAccountRpc.releaseMachine"), ["AppMageAccountRpc.releaseMachine", {}, "ELEV"]);
  const after = container.children.at(-1);
  assert.doesNotMatch(after.innerHTML, /id="pc-portal-url"[^>]*disabled/, "the portal can change now");
  assert.match(after.innerHTML, /isn(?:'|&#39;)t joined to an AppMage Account/);
});

test("a refused leave shows why", async () => {
  const make = fakeDom();
  const calls = [];
  const shell = shellWith({
    "SupernetRpc.getStatus": { enrolled: true, portalUrl: "http://x", isDefaultUrl: false },
    "AppMageAccountRpc.accountState": { ok: true, state: "joined-signed-out" },
    "AppMageAccountRpc.releaseMachine": { ok: false, code: "ADMIN_REQUIRED", error: "Needs an administrator of this computer." },
  }, calls);
  const panel = new PortalConnectionPanel();
  const container = make();
  await panel.render(shell, container);
  const root = container.children[0];
  const out = await panel.leave(shell, root, root.querySelector("#pc-leave-btn"));
  assert.equal(out.ok, false);
  assert.equal(root.querySelector("#pc-error").textContent, "Needs an administrator of this computer.");
});
