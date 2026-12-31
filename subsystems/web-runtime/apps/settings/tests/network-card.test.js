// Design decisions D5/S7 (2026-12-13): Settings' AppMage Account section is the one home for sign-in, sync
// and the private network. The separate AppMage Account (Supernet) page is gone; its status and
// actions are this card under the account card, and turning the private network on or off is an
// administrator's (locked with Settings; the server checks again). Since the cutover
// (appmage-mesh-network.md PAR-5) the network is the mesh: MeshRpc.status and MeshRpc.setEnabled.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { ownGlobals } from "./helpers/own-globals.js";

ownGlobals({ document: { createElement: () => { let text = ""; return { set textContent(v) { text = String(v); }, get innerHTML() { return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); } }; } } });

const { default: NetworkCard } = await import("../src/client/components/panels/NetworkCard.js");
const t = (s, r) => `⟦${String(s).replace(/\{(\w+)\}/g, (_, k) => r?.[k] ?? "")}⟧`;

const JOINED = { enrolled: true, machineId: "m-1", subscriptionId: "s-1", portalUrl: "https://portal.example", agentConnected: true,
  remoteAccessEnabled: true };
// The §7.6 mesh status object (MeshRpc.status).
const DEGRADED = { ok: true, enabled: true, state: "degraded", label: "Degraded", addresses: ["100.83.12.7", "fd9d::1"], name: "pc",
  peersOnline: 1, paths: { direct: 0, relayed: 1, peerRelay: 0 }, policy: { version: 2, applied: true }, lkg: true, error: "relay only" };

function card(status, { token = null, mesh = DEGRADED } = {}) {
  const calls = [];
  const shell = { elevationToken: token, rpc: async (m, p, c) => {
    calls.push([m, c?.elevationToken || null, p]);
    if (m === "SupernetRpc.getStatus") return status;
    if (m === "MeshRpc.status") return mesh;
    return { ok: true };
  } };
  const c = new NetworkCard({ log: { warn() {} }, t, shell });
  c.host = { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };
  return { c, calls };
}

test("joined: the computer's link and the private network, nothing when not joined", async () => {
  const { c } = card(JOINED, { token: "UNLOCKED" });
  await c.refresh();
  const html = c.host.innerHTML;
  assert.match(html, /data-testid="network-card"/);
  assert.match(html, /⟦Private network⟧/);
  for (const v of ["m-1", "s-1", "https://portal.example", "⟦Connected⟧", "⟦Degraded⟧", "100.83.12.7", "working right now.⟧", "⟦Mesh⟧"]) assert.ok(html.includes(v), v);
  assert.match(html, /data-net-act="mesh-off"(?![^>]*disabled)[^>]*>[^]*?⟦Turn the mesh off⟧/);
  assert.doesNotMatch(html, /Supernet|Retry|needs-login|other-mesh/, "no baseline VPN words or states");
  const off = card({ enrolled: false });
  await off.c.refresh();
  assert.equal(off.c.host.innerHTML, "", "the AppMage Account card above says it isn't joined");
});

test("the link to the account says why in plain words and Try again works while Settings is locked", async () => {
  const down = { ...JOINED, agentConnected: false, agentLink: { state: "unreachable", code: "interrupted", label: "Joined, can't reach the portal", reason: "Connection closed (1006)" } };
  const { c, calls } = card(down);
  await c.refresh();
  assert.ok(c.host.innerHTML.includes("⟦The connection was interrupted.⟧"));
  assert.doesNotMatch(c.host.innerHTML, /1006/);
  assert.match(c.host.innerHTML, /data-net-act="retry-link"(?![^>]*disabled)[^>]*>[^]*?⟦Try again⟧/);
  const rpc = c.shell.rpc;
  c.shell.rpc = async (m, p, o) => { if (m !== "SupernetRpc.retryConnection") return rpc(m, p, o); calls.push([m]); return { result: "connected", status: JOINED }; };
  const pressed = [c.act("retry-link"), c.act("retry-link")];
  assert.match(c.host.innerHTML, /data-net-act="retry-link" disabled/);
  assert.ok(c.host.innerHTML.includes("⟦Trying to connect…⟧"));
  await Promise.all(pressed);
  assert.equal(calls.filter(([m]) => m === "SupernetRpc.retryConnection").length, 1);
  assert.doesNotMatch(c.host.innerHTML, /retry-link/, "connected: nothing to retry");
});

test("opening the page while the link is down tries once; repaints and a link that is up don't", async () => {
  const down = { ...JOINED, agentConnected: false, agentLink: { state: "unreachable", code: "unreachable" } };
  const opened = (calls) => calls.filter(([m]) => m === "SupernetRpc.retryConnection").map(([, , p]) => p);
  const { c, calls } = card(down);
  await c.mount({ ...c.host, isConnected: true });
  await c.refresh();
  assert.deepEqual(opened(calls), [{ opened: true }]);
  c.destroy?.();
  const up = card(JOINED);
  await up.c.mount({ ...up.c.host, isConnected: true });
  assert.deepEqual(opened(up.calls), []);
});

test("the mesh badge follows the §7.6 state; off or not running offers Turn on", async () => {
  for (const [mesh, words, act] of [
    [{ ok: true, enabled: true, state: "connected", addresses: ["100.83.12.7"] }, "⟦Connected⟧", "mesh-off"],
    [{ ok: true, enabled: false, state: "disabled", addresses: ["100.83.12.7"] }, "⟦Off⟧", "mesh-on"],
    [{ ok: false, code: "MESH_OFF" }, "⟦Not running⟧", "mesh-on"],
    [{ ok: true, enabled: true, state: "revoked" }, "⟦Removed from the mesh⟧", "mesh-off"],
  ]) {
    const { c } = card(JOINED, { token: "UNLOCKED", mesh });
    await c.refresh();
    const html = c.host.innerHTML;
    assert.ok(html.includes(words), `${mesh.state || mesh.code}: ${words}`);
    assert.match(html, new RegExp(`data-net-act="${act}"`));
    if (mesh.state === "disabled") assert.ok(!html.includes("100.83.12.7"), "no address while off");
  }
});

test("locked: on and off are an administrator's and wait for the unlock; unlocked they carry its approval", async () => {
  const locked = card(JOINED);
  await locked.c.refresh();
  assert.match(locked.c.host.innerHTML, /data-net-act="mesh-off"[^>]*disabled/);
  assert.match(locked.c.host.innerHTML, /data-testid="appmage-machine-locked"/);
  const out = await locked.c.act("mesh-off");
  assert.equal(out.locked, true);
  assert.ok(!locked.calls.some(([m]) => m === "MeshRpc.setEnabled"), "nothing is sent while locked");
  const open = card(JOINED, { token: "UNLOCKED" });
  await open.c.refresh();
  await open.c.act("mesh-off");
  await open.c.act("mesh-on");
  assert.deepEqual(open.calls.filter(([m]) => m === "MeshRpc.setEnabled").map(([m, tok, p]) => [m, tok, p]),
    [["MeshRpc.setEnabled", "UNLOCKED", { enabled: false }], ["MeshRpc.setEnabled", "UNLOCKED", { enabled: true }]]);
  assert.ok(!open.calls.some(([m]) => /SupernetRpc\.(enable|disable)/.test(m)));
});

test("one home: the private network lives on Settings › Mesh; the AppMage Account page shows one row that opens it", async () => {
  const panels = new URL("../src/client/components/panels/", import.meta.url);
  const mesh = fs.readFileSync(new URL("MeshPanel.js", panels), "utf8");
  assert.match(mesh, /new NetworkCard\(this\)/, "private network details are part of Mesh");
  assert.ok(mesh.indexOf("mesh-network-card-host") < mesh.indexOf('data-i18n="Peers"'), "above the peers");
  const page = fs.readFileSync(new URL("AppMageAccountPanel.js", panels), "utf8");
  assert.match(page, /mount\(NetworkCard, "#network-card-host", "Private network", \{ summary: true \}\)/);
  const online = fs.readFileSync(new URL("OnlineAccountsPanel.js", panels), "utf8");
  assert.doesNotMatch(online, /NetworkCard|AppMageAccountCard|AccountSyncCard/, "not mixed with outside accounts");
  assert.ok(!fs.existsSync(new URL("ProAccountPanel.js", panels)), "no separate Supernet page");
  const moved = fs.readFileSync(new URL("../src/client/components/movedPanels.js", import.meta.url), "utf8");
  const shell = fs.readFileSync(new URL("../src/client/components/OsSettingsShell.js", import.meta.url), "utf8");
  assert.match(moved, /proaccount: \{ panel: "mesh" \}/, "old links open the Mesh page");
  assert.match(shell, /activeTab !== "mesh"\) return;\s*await this\.activePanelInstance\?\.networkCard/, "live link changes refresh the row on Mesh");

  // The summary row: the status badge and address, and its header opens the Mesh page.
  const opened = [];
  const { c } = card(JOINED, { mesh: { ok: true, enabled: true, state: "connected", addresses: ["100.83.12.7"] } });
  c.shell.openPanel = (p) => opened.push(p);
  c.summary = true;
  await c.refresh();
  const html = c.host.innerHTML;
  assert.match(html, /data-testid="network-card" data-summary="1"/);
  assert.match(html, /data-opens="mesh"/);
  assert.ok(html.includes("⟦Connected⟧") && html.includes("100.83.12.7"));
  assert.doesNotMatch(html, /m-1|s-1|data-net-act/, "no ids or actions here: they are on the Mesh page");

  // On the Mesh page the row has no second mesh switch (the page's own section has it).
  const onMesh = card(JOINED);
  onMesh.c.withMesh = false;
  await onMesh.c.refresh();
  assert.ok(onMesh.c.host.innerHTML.includes("m-1"), "ids under Details");
  assert.doesNotMatch(onMesh.c.host.innerHTML, /data-net-act="mesh-|appmage-machine-locked/);
});
