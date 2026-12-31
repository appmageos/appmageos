// Settings › Paired devices: the MageLink devices this computer trusts, from
// DeviceTrustRpc. Rename, forget (asked first, the person's own) and the first-connection policy.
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
  assert.equal(Panel.label, "Paired devices");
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

test("renders the list from DeviceTrustRpc.list, escaped, with Forget and the policy as the person's own", async () => {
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

test("a list that was not read is told in our words, without the choices", async () => {
  const shell = { t: (s) => s, rpc: async () => ({ ok: false, code: "DEVICE_TRUST_FAILED", error: "No account" }) };
  const container = fakeContainer();
  await new Panel().render(shell, container);
  assert.match(container.innerHTML, /Paired devices could not be read\./u);
  assert.doesNotMatch(container.innerHTML, /No account|cd-policy" value|data-unrecognised/u);
});

test("forgetting asks first and calls revoke only after yes", async () => {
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
  assert.ok(!calls.includes("DeviceTrustRpc.revoke"), "no answer, nothing is forgotten");
  answer = true;
  await panel.act("remove", el);
  assert.ok(calls.includes("DeviceTrustRpc.revoke"));
});

test("each paired device shows what it may do here; only the person's own click changes it", async () => {
  const calls = [];
  const listed = { policy: "ask", unrecognised: "off", devices: [{ ...devices[1], permissions: { desktop: "allow", assistant: "ask" } }, { ...devices[2], remembered: false, permissions: { desktop: "off", assistant: "allow" } }, devices[0]] };
  let sure = false;
  const shell = { t: (s, r = {}) => s.replace(/\{(\w+)\}/g, (_, k) => r[k] ?? ""), rpc: async (m, p) => { calls.push([m, p]); return m.endsWith(".list") ? listed : { ok: true }; }, runPanelOperation: async (_o, fn) => fn(), confirmDialog: async () => sure };
  const container = fakeContainer();
  const panel = new Panel();
  await panel.render(shell, container);
  const html = container.innerHTML;
  const checked = [...html.matchAll(/data-use="(\w+)" data-id="(dev_.)[^"]*" value="(\w+)" checked/gu)].map((m) => m.slice(1));
  assert.deepEqual(checked.sort(), [["assistant", "dev_b", "ask"], ["assistant", "dev_c", "allow"], ["desktop", "dev_b", "allow"], ["desktop", "dev_c", "off"]]);
  assert.match(html, /data-unrecognised value="off" checked/u);
  assert.match(html, /Until it disconnects/u);
  assert.equal((html.match(/data-human-only><input type="radio" name="cd-(?:desktop|assistant|unrecognised)/gu) || []).length, 15);
  await panel.setPermission({ value: "off", dataset: { use: "desktop", id: devices[1].deviceId } });
  assert.deepEqual(calls.find(([m]) => m.endsWith("setPermission")), ["DeviceTrustRpc.setPermission", { deviceId: devices[1].deviceId, use: "desktop", setting: "off" }]);
  const allow = { value: "allow", dataset: { unrecognised: "" } };
  await panel.setUnrecognised(allow);
  assert.ok(!calls.some(([m]) => m.endsWith("setUnrecognised")), "Allow for unrecognised devices is confirmed first");
  sure = true;
  await panel.setUnrecognised(allow);
  assert.ok(calls.some(([m, p]) => m.endsWith("setUnrecognised") && p.setting === "allow"));
});
