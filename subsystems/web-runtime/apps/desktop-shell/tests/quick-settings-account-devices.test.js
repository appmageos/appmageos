// Quick Settings' AppMage Account tile is the home of the person's devices
// (2026-12-08: no Devices app, no new panel icon). The tile says how many devices are online or
// "Not signed in"; its detail lists every computer and phone with online, direct/relayed, battery
// when reported and last seen; an action shows only when the backend lists it for that device.
import test from "node:test";
import assert from "node:assert/strict";
import { ComponentBase } from "../../system-ui-server/src/client/core/ComponentBase.js";
import { OsQuickSettings } from "../src/client/components/overlays/OsQuickSettings.js";
import { accountStateSentence, accountTileSubtitle, devicesSectionHtml, deviceStatusParts } from "../src/client/components/overlays/QuickAccountDevices.js";

const t = (key, vars) => String(key).replace(/\{(\w+)\}/g, (_, k) => (vars && k in vars ? String(vars[k]) : `{${k}}`));
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const NOW = Date.parse("2026-12-08T12:00:00Z");

const VIEW = {
  ok: true, signedIn: true, joined: true, total: 4, online: 3, sources: { computers: "portal", devices: "portal" },
  devices: [
    { id: "m-here", kind: "computer", name: "devvm", current: true, online: true, link: null, battery: null, lastSeen: null, actions: [], remoteUrl: null },
    { id: "m-aspen", kind: "computer", name: "aspen <b>", current: false, online: true, link: "relayed", battery: null, lastSeen: "2026-12-08T11:59:00Z", actions: ["remote-desktop"], remoteUrl: "https://portal.test/app/remote?machine=m-aspen" },
    { id: "dev_phone", kind: "phone", name: "Pixel", current: false, online: true, connectedHere: true, link: null, battery: { percent: 64, charging: false }, lastSeen: "2026-12-08T11:58:00Z", actions: [], remoteUrl: null },
    { id: "m-old", kind: "computer", name: "old laptop", current: false, online: false, link: null, battery: null, lastSeen: "2026-12-08T09:00:00Z", actions: [], remoteUrl: null },
  ],
};

test("the tile says how many devices are online, or that nobody is signed in", () => {
  assert.equal(accountTileSubtitle(null, t), null, "not loaded yet: the link's own label stays");
  assert.equal(accountTileSubtitle({ signedIn: false, joined: false, online: 0 }, t), "Not signed in");
  assert.equal(accountTileSubtitle({ signedIn: true, joined: true, online: 1 }, t), "1 device online");
  assert.equal(accountTileSubtitle(VIEW, t), "3 devices online");
  const qs = Object.create(OsQuickSettings.prototype);
  qs.t = t;
  const tile = qs.getProTileState({ enrolled: true, agentConnected: true, remoteAccessEnabled: true });
  assert.equal(qs.accountTileLabel(tile), "Remote ready");
  qs._accountDevices = VIEW;
  assert.equal(qs.accountTileLabel(tile), "3 devices online");
});

test("each device says online and how, battery when reported, or when it was last seen", () => {
  assert.deepEqual(deviceStatusParts(VIEW.devices[0], t, { now: NOW }), ["This computer"]);
  assert.deepEqual(deviceStatusParts(VIEW.devices[1], t, { now: NOW }), ["Online", "Relayed"]);
  assert.deepEqual(deviceStatusParts(VIEW.devices[2], t, { now: NOW }), ["Online", "Connected to this computer", "64% battery"]);
  assert.deepEqual(deviceStatusParts(VIEW.devices[3], t, { now: NOW }), ["Offline · last seen 3 hours ago"]);
});

test("the list draws every device; remote desktop only where the backend offers it", () => {
  const html = devicesSectionHtml(VIEW, { t, esc, now: NOW });
  assert.match(html, /Your devices/);
  assert.match(html, /3 of 4 online/);
  assert.equal((html.match(/class="quick-device-row"/g) || []).length, 4);
  assert.equal((html.match(/data-device-action="remote-desktop"/g) || []).length, 1);
  assert.match(html, /data-device-action="remote-desktop" data-device-id="m-aspen"/);
  assert.ok(!html.includes("aspen <b>"), "names are escaped");
  assert.ok(!/remoteUrl|https:\/\/portal/.test(html), "the URL stays in state, not in the markup");
  const partial = devicesSectionHtml({ ...VIEW, sources: { computers: "this-computer", devices: "portal" } }, { t, esc, now: NOW });
  assert.match(partial, /Other computers on the account aren(&#39;|')t listed for this sign-in\./);
  assert.match(devicesSectionHtml({ signedIn: false, joined: false, devices: [] }, { t, esc }), /Sign in to your AppMage Account to see your devices\./);
  assert.match(devicesSectionHtml(null, { t, esc, error: "X" }), /Couldn(&#39;|')t load your devices\./);
});

test("the detail is titled AppMage Account and holds the devices and Manage devices", () => {
  globalThis.document ||= { documentElement: { lang: "en" } };
  const detail = { innerHTML: "", dataset: {}, classList: { add() {}, remove() {}, contains: () => false }, querySelector: () => null, querySelectorAll: () => [] };
  const root = { querySelector: (sel) => (sel === "#quick-detail" ? detail : null) };
  const qs = Object.create(OsQuickSettings.prototype);
  qs.t = t;
  qs._accountDevices = VIEW;
  qs.renderProAccountDetail(root, { enrolled: true, agentConnected: true, remoteAccessEnabled: true, portalUrl: "https://portal.test" }, () => {});
  assert.match(detail.innerHTML, /quick-detail-title-text">AppMage Account</);
  assert.ok(!detail.innerHTML.includes("OSPortal"));
  assert.match(detail.innerHTML, /data-testid="quick-account-devices"/);
  assert.match(detail.innerHTML, /data-manage-devices/);
  assert.match(detail.innerHTML, /Manage devices/);
  assert.match(detail.innerHTML, /Control channel/, "the account rows stay");
});

test("remote desktop opens the device's remote page through the command; refused where not offered", async () => {
  const opened = [];
  const owner = new OsQuickSettings({ appClient: {} });
  owner.container = { isConnected: true };
  owner.rpc = async (method, params) => { if (method === "DesktopAppRegistryRpc.openUrl") opened.push(params.url); return { ok: true }; };
  owner._accountDevices = VIEW;
  await ComponentBase.prototype.initialize.call(owner);
  const contract = owner.applicationContract;
  const done = await contract.execute("desktop.quick.account.device.remote.open", { deviceId: "m-aspen" });
  assert.equal(done.verification?.passed ?? true, true);
  assert.deepEqual(opened, ["https://portal.test/app/remote?machine=m-aspen"]);
  await assert.rejects(contract.execute("desktop.quick.account.device.remote.open", { deviceId: "dev_phone" }), { code: "CONTROL_NOT_ACTIONABLE" });
  await assert.rejects(contract.execute("desktop.quick.account.device.remote.open", { deviceId: "nope" }), { code: "TARGET_NOT_FOUND" });
  assert.equal(opened.length, 1);
  const state = contract.read("desktop.quick.account.devices.state").value;
  assert.equal(state.online, 3);
  assert.ok(state.devices.every((d) => !("remoteUrl" in d)), "the Assistant's view has no URLs");
  owner.container = null; owner.destroy();
});

// Leaving an account (reported on a test laptop, 2026-12-08): signed out, Online Accounts said "signed out"
// while this tile kept counting devices and said connected. It says joined and signed in or out in
// the same words as Settings (the backend's accountState).
test("the tile and its detail say joined and signed out, in the words Settings uses", () => {
  const view = { ...VIEW, signedIn: false, accountState: { state: "joined-signed-out", account: "Omnix" } };
  assert.equal(accountTileSubtitle(view, t), "Joined · signed out");
  assert.equal(accountTileSubtitle({ signedIn: true, joined: false, online: 0, accountState: { state: "signed-in-not-joined" } }, t), "Signed in · not joined");
  assert.equal(accountTileSubtitle({ signedIn: false, joined: false, online: 0, accountState: { state: "not-joined" } }, t), "Not joined");
  assert.equal(accountTileSubtitle({ ...VIEW, accountState: { state: "joined-signed-in" } }, t), "3 devices online", "signed in: the devices count");
  assert.equal(accountStateSentence(view.accountState, t), "This computer is joined to Omnix; you're signed out.");
  const html = devicesSectionHtml(view, { t, esc, now: NOW });
  assert.match(html, /Sign in to your AppMage Account to see your other devices\./);
  const qs = Object.create(OsQuickSettings.prototype);
  qs.t = t;
  qs._accountDevices = view;
  assert.equal(qs.getProStatusRows({ enrolled: true })[0].value, "Joined · signed out");
  qs._accountDevices = { ...VIEW, accountState: { state: "joined-signed-in" } };
  assert.equal(qs.getProStatusRows({ enrolled: true })[0].value, "Joined · signed in");
  assert.equal(qs.getProTileState({ enrolled: false }).label, "Not joined");
});
