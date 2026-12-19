// AppMageAccountRpc.devices — every computer and MageLink device on the account, from
// the sources that exist (the portal's MachineRpc.list and DeviceRpc.list through the account
// sign-in, this computer's own link, the devices trusted here, the mesh peers from appmage-meshd). When the
// portal refuses the computer list for this sign-in, only this computer is listed and the result
// says so. No token, key or e-mail leaves the projection.
import test from "node:test";
import assert from "node:assert/strict";
import AppMageAccountService from "../src/server/services/AppMageAccountService.js";
import { memoryLogins } from "../src/server/services/appmage-account-logins.js";
import { projectAccountDevices, meshLink, remoteDesktopUrl, deviceKind } from "../src/server/helpers/account-devices.js";

const BASE = "http://portal.test:4035";
// appmage-meshd's {op:"peers"} reply (MeshRpc.peers): node ids are the coordinator's, not machine
// ids; a peer is the portal machine whose heartbeat reported the same mesh address.
const MESH = { ok: true, peers: [
  { nodeId: "n-1", name: "aspen", addresses: ["100.94.1.2/32", "fd9d:1::2/128"], path: "relayed", lastHandshakeMs: 1 },
  { nodeId: "n-2", name: "nuc", addresses: ["100.94.1.3/32", "fd9d:1::3/128"], path: "direct", lastHandshakeMs: 1 },
  { nodeId: "n-3", name: "spare", addresses: ["100.94.1.9/32"], path: "none" },
] };
const MACHINES = [
  { machineId: "m-here", name: "devvm", status: "online", lastSeen: "2026-12-08T11:00:00Z", supernet: { addresses: ["100.94.1.1"] }, agentToken: "AGENT-secret" },
  { machineId: "m-aspen", name: "aspen", status: "online", lastSeen: "2026-12-08T11:59:00Z", supernet: { state: "connected", addresses: ["100.94.1.2", "fd9d:1::2"] }, remoteLogins: [{ id: "joined" }] },
  { machineId: "m-nuc", name: "nuc", status: "online", lastSeen: "2026-12-08T11:59:30Z", supernet: { state: "connected", addresses: ["fd9d:1::3"] } },
  { machineId: "m-old", name: "old laptop", status: "offline", lastSeen: "2026-12-01T09:00:00Z" },
  // Online, but its heartbeat names no mesh address this computer has as a peer: no link is guessed.
  { machineId: "m-far", name: "far", status: "online", lastSeen: "2026-12-08T11:58:00Z", supernet: { state: "connected", addresses: ["100.94.7.7"] } },
];
const PHONES = [
  { deviceId: "dev_phone", kind: "app", name: "Pixel", platform: "android", lastSeenAt: "2026-12-08T10:00:00Z", userEmail: "owner@example.com", keyJkt: "JKT-secret" },
  { deviceId: "dev_gone", kind: "app", name: "Old phone", platform: "ios", revokedAt: "2026-11-01T00:00:00Z" },
  { deviceId: "dev_web", kind: "browser", name: "Web browser", platform: "web" },
];

test("the projection lists every computer and phone with online, link and the actions each offers", () => {
  const view = projectAccountDevices({ signedIn: true, here: { enrolled: true, machineId: "m-here" }, link: { up: true }, hostname: "devvm",
    machines: MACHINES, phones: PHONES, trusted: [{ deviceId: "dev_phone", live: 1 }], mesh: MESH, portalUrl: BASE });
  assert.deepEqual(view.devices.map((d) => d.id), ["m-here", "m-nuc", "m-aspen", "m-far", "dev_phone", "m-old"]);
  assert.equal(view.total, 6);
  assert.equal(view.online, 5);
  assert.deepEqual(view.sources, { computers: "portal", devices: "portal" });
  const [here, nuc, aspen, far, phone, old] = view.devices;
  assert.equal(far.link, null, "no mesh peer has that machine's address");
  assert.equal(here.current, true);
  assert.deepEqual(here.actions, [], "no remote desktop to this computer itself");
  assert.equal(nuc.link, "direct");
  assert.equal(aspen.link, "relayed");
  assert.deepEqual(aspen.actions, ["remote-desktop"]);
  assert.equal(aspen.remoteUrl, `${BASE}/app/remote?machine=m-aspen`);
  assert.equal(phone.kind, "phone");
  assert.equal(phone.online, true, "a live MageLink session here is online");
  assert.equal(phone.battery, null, "no battery until the phone reports one");
  assert.deepEqual(phone.actions, []);
  assert.equal(old.online, false);
  assert.deepEqual(old.actions, [], "no action for an offline computer");
  assert.equal(old.lastSeen, "2026-12-01T09:00:00.000Z");
  const text = JSON.stringify(view);
  for (const secret of ["AGENT-secret", "JKT-secret", "owner@example.com", "n-1", "remoteLogins"]) assert.ok(!text.includes(secret), `leaks ${secret}`);
});

test("without the portal's computer list only this computer is listed, and the result says so", () => {
  const view = projectAccountDevices({ signedIn: true, here: { enrolled: true, machineId: "m-here" }, link: { up: false }, hostname: "devvm",
    machines: null, phones: null, trusted: [{ deviceId: "dev_phone", name: "Pixel", platform: "android", live: 0 }, { deviceId: "dev_x", state: "revoked", revokedAt: "2026-01-01" }], portalUrl: BASE });
  assert.deepEqual(view.sources, { computers: "this-computer", devices: "this-computer" });
  assert.deepEqual(view.devices.map((d) => [d.id, d.name, d.online]), [["m-here", "devvm", false], ["dev_phone", "Pixel", false]]);
  const out = projectAccountDevices({ signedIn: false, here: { enrolled: false } });
  assert.deepEqual([out.signedIn, out.joined, out.total], [false, false, 0]);
});

test("small rules: kinds, mesh links and the remote page address", () => {
  assert.equal(deviceKind("android"), "phone");
  assert.equal(deviceKind("linux"), "computer");
  assert.equal(meshLink({ path: "none" }), null, "only a peer with a path now has a link");
  assert.equal(meshLink({ path: "direct" }), "direct");
  assert.equal(meshLink({ path: "peerRelay" }), "relayed", "a peer relay is relayed too");
  assert.equal(meshLink(null), null);
  assert.equal(remoteDesktopUrl("javascript:alert(1)", "m"), null);
  assert.equal(remoteDesktopUrl(`${BASE}/`, "a b"), `${BASE}/app/remote?machine=a%20b`);
});

function service({ refuseMachines = false } = {}) {
  const asked = [];
  const supernet = {
    enrolled: true, subscriptionId: "s1", machineId: "m-here",
    async getPortalUrl() { return BASE; },
    // One meshd round trip set: the peers come with the status (review L6), never a second call.
    async getStatus({ withMeshPeers = false } = {}) { return { enrolled: true, machineId: "m-here", subscriptionId: "s1", agentConnected: true, supernet: { ok: true, state: "connected" }, ...(withMeshPeers ? { meshPeers: MESH } : {}) }; },
    async meshPeers() { throw new Error("devices() must not ask meshd for the peers a second time"); },
  };
  const trust = { async list() { return { policy: "ask", devices: [{ deviceId: "dev_phone", live: 0 }] }; } };
  const svc = new AppMageAccountService({ io: { emit() {} }, getService: async (n) => (n === "OSSupernet" ? supernet : n === "DeviceTrustService" ? trust : null) }, {});
  svc.log = { info() {}, warn() {}, error() {}, debug() {} };
  svc.storeOverride = memoryLogins();
  svc.fetchImpl = async (url, init) => {
    const u = new URL(url);
    const json = (status, body) => ({ ok: status < 300, status, json: async () => body });
    if (u.pathname === "/public/oauth/token") return json(200, { access_token: "ACCESS-secret", expires_in: 3600, refresh_token: "REFRESH-2-secret", scope: "account store ai sync" });
    const body = JSON.parse(init.body || "{}");
    asked.push({ method: body.method, token: init.headers["x-session-token"] });
    if (body.method === "MachineRpc.list") return refuseMachines ? json(403, { error: { message: "A computer's sign-in can't do that. Use the portal in a browser." } }) : json(200, { result: MACHINES });
    if (body.method === "DeviceRpc.list") return json(200, { result: PHONES });
    return json(404, {});
  };
  return { svc, asked };
}

async function signIn(svc) {
  await svc.storeOverride.save({ secret: "REFRESH-1-secret", attributes: { loginId: "l1", email: "owner@example.com", subscriptionId: "s1", portalUrl: BASE, scope: "account store ai sync" } });
}

test("the service asks the portal once per 15 s with the computer's own login, and never returns a token", async () => {
  const { svc, asked } = service();
  await signIn(svc);
  const view = await svc.devices();
  assert.deepEqual(asked.map((a) => a.method).sort(), ["DeviceRpc.list", "MachineRpc.list"]);
  assert.equal(view.total, 6);
  assert.equal(view.devices.find((d) => d.id === "m-aspen").link, "relayed");
  assert.equal(view.devices.find((d) => d.id === "m-nuc").link, "direct", "matched by its IPv6 mesh address");
  await svc.devices();
  assert.equal(asked.length, 2, "cached");
  await svc.devices({ fresh: true });
  assert.equal(asked.length, 4, "fresh asks again");
  const text = JSON.stringify(view);
  for (const s of ["ACCESS-", "REFRESH-", "AGENT-secret"]) assert.ok(!text.includes(s), `leaks ${s}`);
});

test("a portal that refuses the computer list for this sign-in gives this computer and the phones", async () => {
  const { svc } = service({ refuseMachines: true });
  await signIn(svc);
  const view = await svc.devices();
  assert.equal(view.sources.computers, "this-computer");
  assert.deepEqual(view.devices.map((d) => d.id), ["m-here", "dev_phone"]);
  assert.equal(view.devices[0].online, true, "this computer's acknowledged link");
});

test("signed out: no portal call, and the result says not signed in", async () => {
  const { svc, asked } = service();
  const view = await svc.devices();
  assert.equal(view.signedIn, false);
  assert.equal(asked.length, 0);
  // The computer is still joined, and the devices it trusts are still its own.
  assert.deepEqual(view.devices.map((d) => d.id), ["m-here", "dev_phone"]);
  assert.deepEqual(view.sources, { computers: "this-computer", devices: "this-computer" });
});
