// First slice: the Assistant and the person's phone. Status from the account's
// device list, an honest "not yet" for what a phone cannot do, and a send that reports what the
// device channel really did (its record), with the real NotificationRouter and DeviceChannel.
import test from "node:test";
import assert from "node:assert/strict";
import { DeviceChannel } from "../src/server/ai/notify/DeviceChannel.js";
import { NotificationRouter, Presence } from "../src/server/ai/notify/NotificationRouter.js";
import { DEVICE_CAPABILITIES, deviceStatus, sendToDevices } from "../src/server/devices/connector/ConnectedDevices.js";
import { DEVICE_CLI as devicePack } from "../src/server/ai/commands/cli/device.js";
import { PACKS } from "../src/server/ai/commands/index.js";
import { CURRENT_THREAD_ONLY } from "../src/core/agent-self-services.js";

const computer = { id: "m1", kind: "computer", name: "aspen-aspire", current: true, online: true };
const phone = (over = {}) => ({ id: "dev_phone", kind: "phone", platform: "android", name: "Pixel", online: false, connectedHere: false, lastSeen: "2026-12-08T10:00:00.000Z", battery: null, ...over });
const account = (devices, over = {}) => ({ ok: true, signedIn: true, joined: true, devices: [computer, ...devices], ...over });

function transport(devices = 1) {
  const batches = [];
  return { batches, send: async (items) => { batches.push(structuredClone(items)); return { ok: true, results: items.map(() => ({ ok: true, devices })) }; } };
}

function wired({ devices = 1, viewing = true } = {}) {
  const t = transport(devices);
  const channel = new DeviceChannel({ transport: t, localUser: () => "alice" });
  const desktop = { id: "desktop", trusted: true, local: true, delivered: [], deliver: async (i) => desktop.delivered.push(i.id), withdraw: async () => {} };
  const presence = new Presence();
  // The person is looking at the conversation they asked in: a requested send still goes.
  if (viewing) presence.report("w1", { threadId: "t1", visible: true, focused: true });
  const router = new NotificationRouter({ channels: [desktop, channel], presence, settings: () => ({ channels: { message: ["desktop"], question: ["desktop"] } }), setTimer: () => ({ unref() {} }), clearTimer: () => {} });
  return { t, channel, desktop, router, presence };
}

test("status: no phone on the account says so in words; a phone reports online, last seen and battery", () => {
  const none = deviceStatus(account([]));
  assert.equal(none.phones, 0);
  assert.equal(none.canSend, false);
  assert.match(none.summary, /No phone or browser is connected/u);
  const out = deviceStatus(account([phone({ battery: { percent: 64, charging: true } })]), [], { now: Date.parse("2026-12-08T12:00:00Z") });
  assert.equal(out.phones, 1);
  assert.equal(out.canSend, true);
  assert.match(out.summary, /Pixel \(phone\): offline, last seen 2 hours ago, battery 64% and charging/u);
  assert.ok(!out.devices.some((d) => d.kind === "computer"), "computers are AppMageAccountRpc.devices");
  const signedOut = deviceStatus({ ok: true, signedIn: false, joined: false, devices: [] });
  assert.match(signedOut.summary, /not signed in/u);
});

test("status lists what a phone cannot do yet, from the manifest (clipboard, texts, ringing)", () => {
  const out = deviceStatus(account([phone()]));
  const notYet = out.notYet.map((c) => c.id);
  for (const id of ["device.clipboard.read", "device.sms.read", "device.ring", "device.location"]) assert.ok(notYet.includes(id), id);
  assert.deepEqual(out.canNow.map((c) => c.id), DEVICE_CAPABILITIES.filter((c) => c.now).map((c) => c.id));
  assert.ok(out.canNow.some((c) => c.id === "device.notifications.post"));
});

test("send reaches the phone through the device channel even while the person looks at the conversation, and says so from the record", async () => {
  const { t, channel, desktop, router } = wired();
  const out = await sendToDevices({ router, channel, account: async () => account([phone({ online: true })]) }, { text: "Buy milk on the way home", threadId: "t1" }, { id: () => "device-1" });
  assert.equal(out.ok, true);
  assert.equal(out.outcome, "sent");
  assert.equal(out.devices, 1);
  assert.equal(t.batches.length, 1);
  assert.equal(t.batches[0][0].kind, "message");
  assert.equal(t.batches[0][0].state, "open");
  assert.deepEqual(desktop.delivered, [], "only the channel asked for");
  assert.deepEqual(channel.record("device-1").outcome, "sent");
  // Looking at the conversation afterwards does not withdraw what was sent to the phone on purpose.
  await router.seen("t1");
  assert.equal(t.batches.length, 1);
  assert.equal(deviceStatus(account([phone()]), channel.recent()).sent[0].outcome, "sent");
});

test("ask sends a question tied to the conversation", async () => {
  const { t, channel, router } = wired();
  const out = await sendToDevices({ router, channel, account: async () => account([phone()]) }, { text: "Shall I book the 9:40 train?", ask: true, threadId: "t1" }, { id: () => "device-2" });
  assert.equal(out.ok, true);
  assert.equal(out.kind, "question");
  assert.equal(t.batches[0][0].kind, "question");
  assert.match(out.note, /offline now/u);
  assert.match(out.note, /answer comes back to this conversation/u);
  assert.equal(router.list().find((i) => i.id === "device-2")?.threadId, "t1");
});

test("no phone, not joined, or nobody woken: an honest failure, never a claim", async () => {
  const { t, channel, router } = wired();
  const none = await sendToDevices({ router, channel, account: async () => account([]) }, { text: "hi" });
  assert.equal(none.ok, false);
  assert.equal(none.code, "NO_DEVICE");
  assert.equal(t.batches.length, 0, "nothing was sent");
  const unjoined = await sendToDevices({ router, channel, account: async () => account([phone()], { joined: false }) }, { text: "hi" });
  assert.equal(unjoined.code, "NOT_JOINED");
  const empty = wired({ devices: 0 });
  const nobody = await sendToDevices({ router: empty.router, channel: empty.channel, account: async () => account([phone()]) }, { text: "hi" }, { id: () => "device-3" });
  assert.equal(nobody.ok, false);
  assert.equal(nobody.outcome, "no-device");
  assert.match(nobody.error, /no device was there to wake/u);
  // The channel's "nobody last time" does not stop the next explicit send from trying.
  assert.equal(empty.channel.available(), false);
  await sendToDevices({ router: empty.router, channel: empty.channel, account: async () => account([phone()]) }, { text: "again" }, { id: () => "device-4" });
  assert.equal(empty.t.batches.length, 2);
});

test("a portal outage is reported as not delivered", async () => {
  const channel = new DeviceChannel({ transport: { send: async () => { throw Object.assign(new Error("not joined"), { unavailable: true }); } }, localUser: () => "alice" });
  const router = new NotificationRouter({ channels: [channel], presence: new Presence(), settings: () => ({}), setTimer: () => ({ unref() {} }), clearTimer: () => {} });
  const out = await sendToDevices({ router, channel, account: async () => account([phone()]) }, { text: "hi" }, { id: () => "device-5" });
  assert.equal(out.ok, false);
  assert.equal(out.outcome, "not-joined");
});

test("the device pack: status and the commands that work today, each an RPC; send is tied to the conversation", () => {
  assert.ok(PACKS.some((pack) => pack.namespace === "device"));
  assert.equal(devicePack.namespace, "device");
  assert.deepEqual(Object.keys(devicePack.commands).sort(), ["ask", "send", "status"]);
  assert.deepEqual(devicePack.commands.ask.to({ text: "ok?" }), { rpc: "ConnectedDevicesRpc.send", params: { text: "ok?", ask: true } });
  assert.deepEqual(devicePack.commands.status.to({}), { rpc: "ConnectedDevicesRpc.status", params: {} });
  assert.ok(CURRENT_THREAD_ONLY.has("ConnectedDevicesRpc.send"));
});

test("'send your approvals to my phone from now on' is done by the notification settings change (run 211514, g.bg.phone)", async () => {
  const { claimCheck, recordOf, familyOf, actionOf, callOf } = await import("../src/server/ai/tools/ClaimCheck.js");
  const method = "AiAgentRpc.setNotifySettings";
  const params = { channels: { approval: ["desktop", "device"] } };
  const set = recordOf("os_rpc_call", "local-write", { ok: true, method, dispatched: true, verified: false, result: { ok: true, verified: true } }, familyOf("os_rpc_call", { method }), actionOf("os_rpc_call", { method, params }), callOf("os_rpc_call", { method, params }));
  assert.equal(claimCheck("I've set your approvals to go to your phone from now on.", [set], { said: "send your approvals to my phone from now on" })?.reason ?? null, null);
  // A send to a person still needs a send.
  assert.match(claimCheck("I've set it up.", [set], { said: "send Dana the invoice" })?.reason || "", /send/u);
});

test("'my phone' is the person's phone, not the Phone app: phone requests rank the device commands (run 211514)", async () => {
  const { AgentCatalogue } = await import("../src/server/ai/catalogue/AgentCatalogue.js");
  const catalogue = await new AgentCatalogue().load();
  const top = (q) => catalogue.rank(q)[0]?.entry.id;
  assert.equal(top("send 'buy milk on the way home' to my phone"), "cmd:device send");
  assert.equal(top("check my phone"), "cmd:device status");
  assert.equal(top("is my phone online right now?"), "cmd:device status");
  assert.equal(top("ask me on my phone whether I want the 9:40 train tomorrow, yes or no"), "cmd:device ask");
  // The app is still the app.
  assert.ok(catalogue.mentions("open the phone app").apps.includes("org.appmage.Phone"));
  assert.ok(!catalogue.mentions("check my phone").apps.includes("org.appmage.Phone"));
});
