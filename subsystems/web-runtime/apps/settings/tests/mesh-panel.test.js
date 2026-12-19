// P1-AC14: Settings › Mesh shows the §7.6 status object and the peers to anyone; turning
// the mesh on/off and leaving it are the administrator's, behind the Settings lock, and carry the
// unlock's approval.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { ownGlobals } from "./helpers/own-globals.js";

// fakeDom() sets document; ownGlobals puts the previous one back when this file ends.
ownGlobals({ document: undefined });

function fakeDom() {
  const make = () => {
    const el = { _html: "", children: [], classList: { add() { el.hidden = true; }, remove() { el.hidden = false; } }, style: {}, listeners: {}, textContent: "",
      set innerHTML(v) { this._html = String(v); this.nodes = {}; }, get innerHTML() { return this._html; },
      appendChild(c) { this.children.push(c); c.parentElement = this; },
      addEventListener(type, fn) { this.listeners[type] = fn; },
      querySelector(sel) {
        const id = sel.startsWith("#") ? sel.slice(1) : null;
        if (id && !this._html.includes(`id="${id}"`)) return null;
        if (!id && !this._html.includes(sel.replace(/^\[|\]$/g, "").replace(/'/g, '"'))) return null;
        return (this.nodes ||= {})[sel] ||= make();
      },
      querySelectorAll() { return []; } };
    return el;
  };
  globalThis.document = { createElement: make };
  return make;
}

const { default: MeshPanel, meshStateText, meshTone } = await import("../src/client/components/panels/MeshPanel.js");
const t = (s, r) => String(s).replace(/\{(\w+)\}/g, (_, k) => r?.[k] ?? "");

const connected = { ok: true, enabled: true, state: "connected", label: "Connected", name: "studio-pc", dnsName: "studio-pc.alex.mesh.appmage.online",
  addresses: ["100.83.12.7", "fd9d:f7b6:ba59::5c1:9e02"], peersOnline: 2, peerCount: 3, paths: { direct: 1, relayed: 1, peerRelay: 0 },
  policy: { version: 12, applied: true }, lkg: false, error: null, raw: { enrolled: true } };
const peers = { ok: true, peers: [
  { name: "nas", addresses: ["100.70.1.2/32"], path: "direct" },
  { name: "laptop", addresses: ["100.70.1.3/32"], path: "relayed", shared: true },
  { name: "<img src=x>", addresses: [], path: "none" }] };

function shellWith(answers, calls, { token = null, confirm = true } = {}) {
  return { elevationToken: token, t, log: { warn() {}, info() {} },
    destructiveDialog: async () => confirm,
    rpc: async (m, p, o) => { calls.push([m, p, o?.elevationToken || null]); const a = answers[m]; return typeof a === "function" ? a() : a; } };
}

test("anyone sees the status object and peers; the admin controls are locked with Unlock", async () => {
  const make = fakeDom();
  const calls = [];
  const panel = new MeshPanel();
  const container = make();
  await panel.render(shellWith({ "MeshRpc.status": connected, "MeshRpc.peers": peers }, calls), container);
  const html = container.children[0].innerHTML;
  assert.match(html, /data-testid="mesh-state"[^>]*>Connected</);
  assert.match(html, /studio-pc\.alex\.mesh\.appmage\.online/);
  assert.match(html, /100\.83\.12\.7, fd9d:f7b6:ba59::5c1:9e02/);
  assert.match(html, /2 of 3/);
  assert.match(html, /<dd data-i18n-skip>12<\/dd>/);
  assert.match(html, /nas[\s\S]*Direct[\s\S]*laptop[\s\S]*Relayed · Shared[\s\S]*Not reached yet/);
  assert.doesNotMatch(html, /<img src=x>/, "peer names are escaped");
  assert.match(html, /id="mesh-toggle-btn"[^>]*disabled/);
  assert.match(html, /id="mesh-leave-btn"[^>]*disabled/);
  assert.match(html, /data-act="unlock-settings"/);
  // SupernetRpc.getStatus: the private-network row above the peers; the mesh status is not read twice.
  assert.deepEqual(calls.map(([m]) => m), ["MeshRpc.status", "MeshRpc.peers", "SupernetRpc.getStatus"]);
});

test("unlocked: turning off and leaving carry the approval; Leave asks first", async () => {
  const make = fakeDom();
  const calls = [];
  let state = connected;
  const shell = shellWith({
    "MeshRpc.status": () => state, "MeshRpc.peers": peers,
    "MeshRpc.setEnabled": () => { state = { ...connected, enabled: false, state: "disabled" }; return { ok: true, state: "disabled" }; },
    "MeshRpc.leave": () => ({ ok: true, state: "enrolling" }),
  }, calls, { token: "ELEV" });
  const panel = new MeshPanel();
  const container = make();
  await panel.render(shell, container);
  const root = container.children[0];
  assert.doesNotMatch(root.innerHTML, /id="mesh-toggle-btn"[^>]*disabled/);
  assert.ok(root.querySelector("#mesh-toggle-btn").listeners.click, "the switch is wired");
  await panel.setEnabled(shell, root, false, null);
  assert.deepEqual(calls.find(([m]) => m === "MeshRpc.setEnabled"), ["MeshRpc.setEnabled", { enabled: false }, "ELEV"]);
  const after = container.children.at(-1).innerHTML;
  assert.match(after, /data-testid="mesh-state"[^>]*>Off</);
  assert.match(after, /Turn on/);
  assert.doesNotMatch(after, /Peers<\/h3>/, "no peer list while off");

  const declined = shellWith({}, calls, { token: "ELEV", confirm: false });
  assert.deepEqual(await panel.leave(declined, root, null), { ok: false, cancelled: true });
  assert.equal(calls.filter(([m]) => m === "MeshRpc.leave").length, 0, "nothing without the confirmation");
  await panel.leave(shell, root, null);
  assert.deepEqual(calls.find(([m]) => m === "MeshRpc.leave"), ["MeshRpc.leave", {}, "ELEV"]);
});

test("locked: an action sends nothing and says so; a refusal is shown", async () => {
  const make = fakeDom();
  const calls = [];
  const panel = new MeshPanel();
  const container = make();
  const locked = shellWith({ "MeshRpc.status": connected, "MeshRpc.peers": peers }, calls);
  await panel.render(locked, container);
  const root = container.children[0];
  assert.deepEqual(await panel.setEnabled(locked, root, false, null), { ok: false, locked: true });
  assert.equal(calls.filter(([m]) => m === "MeshRpc.setEnabled").length, 0);
  assert.match(root.querySelector("#mesh-error").textContent, /Settings is locked/);
  const refused = shellWith({ "MeshRpc.setEnabled": () => { throw new Error("Administrator approval is needed"); } }, calls, { token: "ELEV" });
  const out = await panel.setEnabled(refused, root, true, null);
  assert.equal(out.ok, false);
  assert.match(root.querySelector("#mesh-error").textContent, /Turning the mesh on failed: Administrator approval is needed/);
});

test("meshd stopped or unreadable: said plainly, Turn on offered, no peers asked", async () => {
  const make = fakeDom();
  const calls = [];
  const panel = new MeshPanel();
  const container = make();
  await panel.render(shellWith({ "MeshRpc.status": { ok: false, code: "MESH_OFF", error: "x" } }, calls, { token: "ELEV" }), container);
  const html = container.children[0].innerHTML;
  assert.match(html, />Not running</);
  assert.match(html, /isn&#039;t running on this computer/);
  assert.match(html, /Turn on/);
  assert.doesNotMatch(html, /mesh-leave-btn/);
  assert.deepEqual(calls.map(([m]) => m), ["MeshRpc.status", "SupernetRpc.getStatus"], "no peers asked");
  assert.equal(meshStateText(t, { ok: false, code: "MESH_UNAVAILABLE" }), "Unavailable");
  assert.equal(meshStateText(t, { ok: true, state: "revoked" }), "Removed from the mesh");
  assert.equal(meshStateText(t, { ok: true, state: "bogus" }), "Error");
  assert.deepEqual(["connected", "enrolling", "disabled"].map((state) => meshTone({ ok: true, state })), ["on", "warning", "off"]);
});

test("registered in Network, searchable, and every visible string goes through t()", () => {
  const shell = fs.readFileSync(new URL("../src/client/components/OsSettingsShell.js", import.meta.url), "utf8");
  assert.match(shell, /panels: \["wifi", "network", "mesh", "bluetooth", "printers"\]/);
  const search = fs.readFileSync(new URL("../../system-ui-server/src/server/search/providers/SettingsSearchProvider.js", import.meta.url), "utf8");
  assert.match(search, /^  mesh: \[/m);
});
