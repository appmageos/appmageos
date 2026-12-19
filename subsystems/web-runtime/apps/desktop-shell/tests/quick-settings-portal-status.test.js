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
  agentLink: { state: "unreachable", label: "Joined, can't reach the portal", reason: "The portal stopped acknowledging this computer" },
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
