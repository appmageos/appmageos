// The devices on the person's AppMage Account, as Quick Settings and the Assistant read
// them (AppMageAccountRpc.devices). One list from the sources that really exist today:
//
//   - computers: the portal's MachineRpc.list through the account sign-in. When the portal refuses
//     it for this sign-in, only this computer is listed (from its own enrolment and link), and
//     `sources.computers` says so; nothing is guessed.
//   - phones and other MageLink devices: the portal's DeviceRpc.list (the `account` scope), else
//     the devices this computer trusts (DeviceTrustService).
//   - online: the portal's machine status, this computer's acknowledged link, and a MageLink
//     device's live session on this computer.
//   - direct or relayed: the mesh peer (MeshRpc.peers, appmage-meshd) that is that machine. A peer
//     is matched to the portal's machine by its mesh addresses, which that machine reports in its
//     heartbeat (`supernet.addresses`, the §7.6 status object) and IPAM keeps unique per account.
//   - battery: only when a source reports it (the MageLink phone app does not yet).
//
// An explicit allowlist of fields: no token, key, push target or e-mail leaves this projection.
const PHONES = new Set(["android", "ios"]);
const COMPUTERS = new Set(["windows", "macos", "linux", "appmageos"]);

export const DEVICE_ACTIONS = Object.freeze(["remote-desktop"]);

export function deviceKind(platform) {
  const p = String(platform || "").toLowerCase();
  if (PHONES.has(p)) return "phone";
  if (COMPUTERS.has(p)) return "computer";
  return p === "web" ? "browser" : "device";
}

const iso = (value) => {
  if (!value) return null;
  const at = new Date(value);
  return Number.isFinite(at.getTime()) ? at.toISOString() : null;
};

const bareIp = (ip) => String(ip || "").split("/")[0].trim();

/** Mesh peers (appmage-meshd `{op:"peers"}` reply) by each of their mesh addresses. */
export function meshPeerIndex(reply) {
  const peers = Array.isArray(reply?.peers) ? reply.peers : [];
  const index = new Map();
  for (const peer of peers) for (const address of peer?.addresses || []) index.set(bareIp(address), peer);
  return index;
}

/** "direct" (peer to peer) or "relayed" (edge relay or a peer relay); null when there is no path now. */
export function meshLink(peer) {
  const path = String(peer?.path || "");
  if (path === "direct") return "direct";
  if (path === "relayed" || path === "peerRelay") return "relayed";
  return null;
}

/** The mesh peer that is portal machine `m`, by the mesh addresses its heartbeat reported. */
function peerOf(m, peers) {
  for (const address of Array.isArray(m?.supernet?.addresses) ? m.supernet.addresses : []) {
    const peer = peers.get(bareIp(address));
    if (peer) return peer;
  }
  return null;
}

function battery(source) {
  const percent = Number(source?.battery?.percent ?? source?.battery?.percentage);
  if (!Number.isFinite(percent) || percent < 0 || percent > 100) return null;
  return { percent: Math.round(percent), charging: source.battery.charging === true };
}

export function remoteDesktopUrl(portalUrl, machineId) {
  const base = String(portalUrl || "").replace(/\/+$/u, "");
  if (!/^https?:\/\//u.test(base) || !machineId) return null;
  return `${base}/app/remote?machine=${encodeURIComponent(machineId)}`;
}

function computerRow(m, { here, link, peers, portalUrl }) {
  const id = String(m.machineId || "");
  const current = Boolean(here?.machineId && id === here.machineId);
  const online = current ? link?.up === true : m.status === "online";
  const peer = current ? null : peerOf(m, peers);
  const remoteUrl = !current && online ? remoteDesktopUrl(portalUrl, id) : null;
  return {
    id, kind: "computer", platform: "appmageos", name: String(m.name || m.hostname || id).slice(0, 80), current, online,
    link: online && !current ? meshLink(peer) : null, battery: battery(m), lastSeen: current && online ? null : iso(m.lastSeen),
    actions: remoteUrl ? ["remote-desktop"] : [], remoteUrl,
    ref: { kind: "device", app: "org.appmage.Settings", id },
  };
}

function magelinkRow(d, live) {
  const id = String(d.deviceId || "");
  return {
    id, kind: deviceKind(d.platform), platform: String(d.platform || "web"), name: String(d.name || "Device").slice(0, 80), current: false,
    // Online only when we can see it: a live MageLink session on this computer.
    online: live > 0, connectedHere: live > 0, link: null, battery: battery(d), lastSeen: iso(d.lastSeenAt),
    actions: [], remoteUrl: null,
    ref: { kind: "device", app: "org.appmage.Settings", id },
  };
}

/**
 * @param {object} input
 * @param {{enrolled:boolean, machineId:?string}} input.here      this computer's enrolment
 * @param {{up:boolean}} input.link                              this computer's portal link
 * @param {string} input.hostname                                 this computer's name
 * @param {?Array} input.machines   portal MachineRpc.list rows, or null when unavailable
 * @param {?Array} input.phones     portal DeviceRpc.list rows, or null when unavailable
 * @param {?Array} input.trusted    DeviceTrustService.list().devices, or null
 * @param {?object} input.mesh      appmage-meshd's peers reply (MeshRpc.peers), or null
 * @param {?string} input.portalUrl the resolved portal URL (OSSupernet.getPortalUrl)
 */
export function projectAccountDevices({ signedIn = false, here = {}, link = {}, hostname = "", machines = null, phones = null, trusted = null, mesh = null, portalUrl = null } = {}) {
  const peers = meshPeerIndex(mesh);
  const rows = [];
  let computers = "none";
  if (Array.isArray(machines)) {
    computers = "portal";
    for (const m of machines) if (m?.machineId) rows.push(computerRow(m, { here, link, peers, portalUrl }));
  }
  if (here?.enrolled && here.machineId && !rows.some((r) => r.current)) {
    if (computers === "none") computers = "this-computer";
    rows.push(computerRow({ machineId: here.machineId, name: hostname, status: link?.up ? "online" : "offline" }, { here, link, peers, portalUrl }));
  }
  const liveById = new Map((Array.isArray(trusted) ? trusted : []).map((d) => [String(d.deviceId), Number(d.live) || 0]));
  const usable = (d) => d?.deviceId && !d.revokedAt && d.state !== "revoked" && d.kind !== "browser";
  let others = "none";
  if (Array.isArray(phones)) {
    others = "portal";
    for (const d of phones) if (usable(d)) rows.push(magelinkRow(d, liveById.get(String(d.deviceId)) || 0));
  } else if (Array.isArray(trusted)) {
    others = "this-computer";
    for (const d of trusted) if (usable(d)) rows.push(magelinkRow(d, Number(d.live) || 0));
  }
  const seen = (r) => new Date(r.lastSeen || 0).getTime() || 0;
  rows.sort((a, b) => Number(b.current) - Number(a.current) || Number(b.online) - Number(a.online) || seen(b) - seen(a) || a.name.localeCompare(b.name));
  return {
    ok: true, signedIn: Boolean(signedIn), joined: Boolean(here?.enrolled), machineId: here?.machineId || null,
    total: rows.length, online: rows.filter((r) => r.online).length,
    sources: { computers, devices: others },
    devices: rows,
  };
}
