// The mesh status object (spec §7.6) that Settings, Quick Settings and `os-cfg mesh status` read,
// built from appmage-meshd's status and peers replies. A stopped or unreadable meshd stays its
// MESH_OFF / MESH_UNAVAILABLE reply. `label` is English for the CLI; the UIs translate by `state`.
export const MESH_STATE_LABELS = Object.freeze({
  disabled: "Off",
  enrolling: "Connecting",
  connected: "Connected",
  degraded: "Degraded",
  revoked: "Removed from the mesh",
  error: "Error",
});

const bare = (address) => String(address).split("/")[0];

/**
 * @param {object} status meshd `{op:"status"}` reply
 * @param {object|null} peers meshd `{op:"peers"}` reply (null when not asked)
 */
export function meshStatusObject(status, peers) {
  if (status?.ok === false) return status;
  const state = Object.hasOwn(MESH_STATE_LABELS, status?.state) ? status.state : "error";
  const listed = peers?.ok === false ? [] : (peers?.peers || []);
  const paths = { direct: 0, relayed: 0, peerRelay: 0 };
  for (const p of listed) if (p.path in paths) paths[p.path] += 1;
  return {
    ok: true,
    enabled: state !== "disabled",
    state,
    label: MESH_STATE_LABELS[state],
    name: status.name || null,
    dnsName: status.dnsName || null,
    addresses: (status.addresses || []).map(bare),
    peersOnline: paths.direct + paths.relayed + paths.peerRelay,
    peerCount: Number(status.peerCount) || 0,
    paths,
    policy: { version: Number(status.policyVersion) || 0, applied: Number(status.seq) > 0 },
    lkg: Boolean(status.onLastKnownGood),
    error: status.error || (state === "error" && status.state !== "error" ? `unknown state ${status.state}` : null),
    raw: status,
  };
}
