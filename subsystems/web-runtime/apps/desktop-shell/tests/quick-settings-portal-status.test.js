// The quick menu's OSPortal view showed every row ticked ("connected for all") while the portal
// listed the computer offline (2026-12-07). Each row now comes from its own source: enrolment, the
// acknowledged portal link, the mesh and remote access, and says why when it isn't connected.
import test from "node:test";
import assert from "node:assert/strict";
import { OsQuickSettings } from "../src/client/components/overlays/OsQuickSettings.js";

const qs = Object.create(OsQuickSettings.prototype);
qs.t = (s) => s;

// What the VM reported: joined, socket to the wrong agent manager; the mesh (§7.6 object) revoked.
const JOINED_UNREACHABLE = {
  enrolled: true,
  agentConnected: false,
  remoteAccessEnabled: false,
  agentLink: { state: "unreachable", code: "silent", label: "Joined, can't reach the portal", reason: "The portal stopped acknowledging this computer" },
  supernet: { ok: true, enabled: true, state: "revoked", label: "Removed from the mesh", addresses: ["100.68.118.237"], error: "revoked by the account" }
};

test("joined but not acknowledged: only the enrolment row is ticked, the others say why", () => {
  const rows = qs.getProStatusRows(JOINED_UNREACHABLE);
  // Rows: account enrolment, control channel, mesh, remote access.
  assert.deepEqual(rows.map((r) => r.ok), [true, false, false, false]);
  assert.deepEqual(rows.slice(1).map((r) => r.label), ["Control channel", "Mesh", "Remote access"]);
  assert.equal(rows[2].value, "Removed from the mesh");
  assert.equal(rows[2].detail, "revoked by the account");
  assert.equal(rows[1].value, "Joined, can't reach the portal");
  assert.match(rows[1].detail, /stopped acknowledging/);
  assert.equal(rows[2].extra, "", "no mesh address shown for a mesh that doesn't carry traffic");
  assert.deepEqual(qs.getProTileState(JOINED_UNREACHABLE), { active: false, warning: true, label: "Joined, can't reach the portal" });
});

test("an older status without an explicit link verdict is never shown as connected", () => {
  const legacy = { enrolled: true, remoteAccessEnabled: true, supernet: { ok: true, state: "connected", addresses: ["100.1.2.3"] } };
  const rows = qs.getProStatusRows(legacy);
  assert.equal(rows[1].ok, false);
  assert.equal(rows[3].ok, false);
  assert.equal(qs.getProTileState(legacy).active, false);
});

test("acknowledged link: rows are ticked and the tile says remote ready", () => {
  const up = { enrolled: true, agentConnected: true, remoteAccessEnabled: true, agentLink: { state: "connected", label: "Connected" },
    supernet: { ok: true, enabled: true, state: "connected", label: "Connected", addresses: ["100.1.2.3", "fd9d::1"], peersOnline: 2 } };
  assert.ok(qs.getProStatusRows(up).every((r) => r.ok));
  assert.equal(qs.getProStatusRows(up)[2].extra, "100.1.2.3");
  assert.equal(qs.getProTileState(up).label, "Remote ready");
  const html = qs.quickStatusRow("Control channel", "Joined, can't reach the portal", false, "", "why");
  assert.match(html, /data-ok="false"/);
  assert.match(html, /why/);
});

// "Connection closed (1006)" stayed there with nothing to press.
test("the control channel row says why in plain words, when it tries again, and has Try again", () => {
  const link = { state: "unreachable", code: "interrupted", label: "Joined, can't reach the portal", reason: "Connection closed (1006)", nextAttemptAt: Date.now() + 200_000 };
  const row = qs.getProStatusRows({ ...JOINED_UNREACHABLE, agentLink: link })[1];
  assert.match(row.detail, /^The connection was interrupted\. It tries again at /);
  assert.doesNotMatch(row.detail, /1006/);
  assert.equal(row.action, "retry-link");
  assert.match(qs.quickStatusRow(row.label, row.value, row.ok, row.extra, row.detail, row.action), /<button[^>]*data-account-retry[^>]*aria-label="Try again"/);
  const offline = qs.getProStatusRows({ ...JOINED_UNREACHABLE, agentLink: { state: "offline", code: "offline", label: "Joined, no internet" } })[1];
  assert.equal(offline.detail, "There is no internet connection. This computer reconnects by itself when the internet is back.");
  for (const status of [{ enrolled: false }, { ...JOINED_UNREACHABLE, agentConnected: true }]) assert.equal(qs.getProStatusRows(status)[1].action, undefined);
});

test("Try again shows trying, asks once however often it is pressed, then shows the answer", async () => {
  const view = Object.create(OsQuickSettings.prototype);
  view.t = (s) => s;
  view.log = { warn() {} };
  view.proStatus = JOINED_UNREACHABLE;
  view.container = {};
  const painted = [];
  view.updateProAccountTile = (_root, status) => painted.push(view.getProStatusRows(status)[1]);
  let calls = 0;
  let answer;
  view.rpc = (method) => { assert.equal(method, "SupernetRpc.retryConnection"); calls += 1; return new Promise((resolve) => { answer = resolve; }); };
  const presses = [view.retryAccountLink(), view.retryAccountLink(), view.retryAccountLink()];
  assert.equal(painted[0].detail, "Trying to connect…");
  await Promise.resolve();
  answer({ result: "connected", status: { ...JOINED_UNREACHABLE, agentConnected: true } });
  assert.deepEqual((await Promise.all(presses)).map((r) => r.result), ["connected", "connected", "connected"]);
  assert.equal(calls, 1);
  assert.equal(painted.at(-1).value, "Connected");
});

test("opening Quick Settings while the link is down tries once and shows the answer; not while it is up", async () => {
  const view = Object.create(OsQuickSettings.prototype);
  for (const name of ["resetToMainView", "bindQuickAudioControls", "registerActiveListeners", "onLanguageChanged", "refreshLiveControls", "refreshMeshTile", "loadAccountDevices"]) view[name] = () => {};
  globalThis.requestAnimationFrame ||= () => 0;
  view.log = { warn() {} };
  view.container = {};
  view.proStatus = JOINED_UNREACHABLE;
  const shown = [];
  view.updateProAccountTile = (_root, status) => shown.push(status.agentConnected);
  const calls = [];
  view.rpc = async (...args) => { calls.push(args); return { result: "connected", status: { ...JOINED_UNREACHABLE, agentConnected: true } }; };
  view.activate();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, [["SupernetRpc.retryConnection", { opened: true }]]);
  assert.deepEqual(shown, [true]);
  view.activate();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 1, "connected now");
});

// appmage-mesh-network.md §7.6 / PAR-6: the mesh row reads the status object; the baseline VPN's
// `connected`, `ip` and `label` fields are gone and must not light the row.
test("the mesh row follows the §7.6 state, and baseline VPN fields alone never tick it", () => {
  const row = (supernet) => qs.getProStatusRows({ enrolled: true, agentConnected: true, remoteAccessEnabled: true, supernet })[2];
  assert.deepEqual([row({ ok: false, code: "MESH_OFF" }).value, row({ ok: false, code: "MESH_OFF" }).ok], ["Not running", false]);
  assert.equal(row({ ok: false, code: "MESH_UNAVAILABLE" }).value, "Unavailable");
  assert.equal(row({ ok: true, state: "disabled", addresses: ["100.1.2.3"] }).extra, "", "no address while off");
  const degraded = row({ ok: true, state: "degraded", addresses: ["100.1.2.3"], error: "relay only" });
  assert.deepEqual([degraded.value, degraded.ok, degraded.extra, degraded.detail], ["Degraded", false, "100.1.2.3", "relay only"]);
  assert.equal(row({ connected: true, label: "Connected", ip: "100.1.2.3" }).ok, false, "old NetBird shape is not the mesh");
  assert.equal(row(undefined).value, "Unavailable");
});
