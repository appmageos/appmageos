// Settings › Connected devices: the MageLink devices this computer trusts, from
// DeviceTrustRpc. Rename, remove (asked first, the person's own) and the first-connection policy.
import test from "node:test";
import assert from "node:assert/strict";

const { default: Panel, sortDevices } = await import("../src/client/components/panels/ConnectedDevicesPanel.js");

const devices = [
  { deviceId: "dev_aaaaaaaaaaaaaaaaaaaaaa", name: "Old phone", platform: "android", keyStrength: "strongbox", state: "revoked", revokedAt: "2026-12-05T10:00:00Z", addedAt: "2026-11-01T10:00:00Z", live: 0 },
  { deviceId: "dev_bbbbbbbbbbbbbbbbbbbbbb", name: "Pixel <9>", ownerEmail: "me@example.com", platform: "android", keyStrength: "strongbox", state: "trusted", decidedBy: "person", addedAt: "2026-12-01T10:00:00Z", lastSeenAt: "2026-12-07T10:00:00Z", live: 0 },
  { deviceId: "dev_cccccccccccccccccccccc", name: "iPad", platform: "ios", keyStrength: "software", state: "trusted", decidedBy: "policy", addedAt: "2026-12-02T10:00:00Z", lastSeenAt: "2026-12-02T10:00:00Z", live: 2 },
];

function fakeContainer() {
  const clicks = [];
  return {
    innerHTML: "",
    clicks,
    querySelectorAll: () => [],
  };
}

test("the panel is discoverable in Settings with its own id and aliases", () => {
  assert.equal(Panel.id, "connected-devices");
  assert.equal(Panel.label, "Connected devices");
  assert.equal(Panel.immediate, true);
  assert.ok(Panel.keywords.includes("magelink"));
});

test("devices: connected first, then most recently used; removed ones apart", () => {
  const { active, removed } = sortDevices(devices);
  assert.deepEqual(active.map((d) => d.name), ["iPad", "Pixel <9>"]);
  assert.deepEqual(removed.map((d) => d.name), ["Old phone"]);
  // A revocation notice for a device never trusted here is not listed.
  const more = sortDevices([...devices, { deviceId: "dev_dddddddddddddddddddddd", name: "Removed device", state: "revoked", revokedAt: "2026-12-08T10:00:00Z", decidedBy: "portal" }]);
  assert.deepEqual(more.removed.map((d) => d.name), ["Old phone"]);
});

test("renders the list from DeviceTrustRpc.list, escaped, with Remove and the policy as the person's own", async () => {
  const calls = [];
  const shell = { t: (s, r = {}) => s.replace(/\{(\w+)\}/g, (_, k) => r[k] ?? ""), rpc: async (m, p) => { calls.push([m, p]); return { policy: "ask", devices }; } };
  const container = fakeContainer();
  const panel = new Panel();
  await panel.render(shell, container);
  assert.deepEqual(calls[0], ["DeviceTrustRpc.list", {}]);
  const html = container.innerHTML;
  assert.match(html, /Pixel &lt;9&gt;/u, "names are escaped");
  assert.doesNotMatch(html, /Pixel <9>/u);
  assert.match(html, /Connected now/u);
  assert.match(html, /Allowed by your policy/u);
  assert.match(html, /Removed devices \(1\)/u);
  assert.match(html, /data-act="remove" data-human-only/u);
  assert.match(html, /<input type="radio" name="cd-policy" value="ask" checked>/u);
  // No key material is ever shown.
  assert.doesNotMatch(html, /publicKey|presenceKey|BEGIN/u);
});

test("an RPC refusal is shown as an error, not a crash", async () => {
  const shell = { t: (s) => s, rpc: async () => ({ ok: false, code: "DEVICE_TRUST_FAILED", error: "No account" }) };
  const container = fakeContainer();
  await new Panel().render(shell, container);
  assert.match(container.innerHTML, /Connected devices could not be read\./u);
  assert.match(container.innerHTML, /No account/u);
});

test("remove asks first and calls revoke only after yes", async () => {
  const calls = [];
  let answer = false;
  const shell = {
    t: (s, r = {}) => s.replace(/\{(\w+)\}/g, (_, k) => r[k] ?? ""),
    rpc: async (m, p) => { calls.push(m); return m.endsWith(".list") ? { policy: "ask", devices } : { ok: true, closed: 1, portal: "revoked" }; },
    destructiveDialog: async () => answer,
    runPanelOperation: async (_o, fn) => fn(),
    showStatus() {},
  };
  const panel = new Panel();
  await panel.render(shell, fakeContainer());
  const el = { dataset: { id: "dev_bbbbbbbbbbbbbbbbbbbbbb" } };
  await panel.act("remove", el);
  assert.ok(!calls.includes("DeviceTrustRpc.revoke"), "no answer, no removal");
  answer = true;
  await panel.act("remove", el);
  assert.ok(calls.includes("DeviceTrustRpc.revoke"));
});
