// The notification router's `device` channel (MageLink push hints through OSPortal).
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createECDH } from "node:crypto";
import { DeviceChannel, sealHint, openSealedHint, PortalHintTransport, AgentLinkHintTransport, FirstAvailableTransport } from "../src/server/ai/notify/DeviceChannel.js";
import { NotificationRouter, Presence } from "../src/server/ai/notify/NotificationRouter.js";

function deviceKey() {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return { ecdh, hintKey: ecdh.getPublicKey().toString("base64url") };
}

function recordingTransport(reply = (items) => ({ ok: true, results: items.map(() => ({ ok: true, devices: 1 })) })) {
  const batches = [];
  return { batches, send: async (items) => { batches.push(structuredClone(items)); const r = reply(items, batches.length); if (r instanceof Error) throw r; return r; } };
}

const approval = { id: "appr-1", kind: "approval", threadId: "t1", urgency: "urgent", title: "Assistant needs your approval", text: "Send an email to Dana about the invoice", request: { id: "appr-1", description: "Send an email to Dana about the invoice" } };

test("a sealed preview opens only with the device's key and only for that item", async () => {
  const phone = deviceKey();
  const blob = sealHint(phone.hintKey, { machineId: "laptop", id: "appr-1" }, { title: "T", text: "secret text" });
  assert.ok(!Buffer.from(blob, "base64url").includes(Buffer.from("secret")));
  assert.deepEqual(await openSealedHint(phone.ecdh, { machineId: "laptop", id: "appr-1" }, blob), { title: "T", text: "secret text" });
  await assert.rejects(openSealedHint(phone.ecdh, { machineId: "laptop", id: "appr-2" }, blob), "bound to the item");
  await assert.rejects(openSealedHint(deviceKey().ecdh, { machineId: "laptop", id: "appr-1" }, blob), "another device cannot open it");
  assert.throws(() => sealHint("abc", { machineId: "m", id: "i" }, {}), /P-256/u);
});

test("deliver sends ids only in the clear and a preview sealed per device; withdraw closes it", async () => {
  const phone = deviceKey();
  const transport = recordingTransport();
  const channel = new DeviceChannel({ transport, machineId: () => "laptop", localUser: () => "alice", devices: async () => [{ deviceId: "iphone", hintKey: phone.hintKey }, { deviceId: "pixel" }] });
  assert.equal(channel.id, "device");
  assert.equal(channel.local, false);
  assert.equal(channel.trusted, false, "not trusted for sensitive approvals until device answers are verified");
  await channel.deliver(approval);
  const [[hint]] = transport.batches;
  assert.deepEqual({ ...hint, sealed: undefined }, { kind: "approval", id: "appr-1", state: "open", localUser: "alice", urgency: "urgent", devices: ["iphone", "pixel"], sealed: undefined });
  assert.deepEqual(Object.keys(hint.sealed), ["iphone"]);
  assert.ok(!JSON.stringify(transport.batches).includes("Dana"), "no content in the clear");
  const preview = await openSealedHint(phone.ecdh, { machineId: "laptop", id: "appr-1" }, hint.sealed.iphone);
  assert.equal(preview.text, "Send an email to Dana about the invoice");
  await channel.withdraw(approval, { status: "approved" });
  assert.deepEqual(transport.batches[1][0], { kind: "approval", id: "appr-1", state: "closed", localUser: "alice", urgency: "urgent", devices: ["iphone", "pixel"] });
});

test("with no trust list the portal decides; an empty trust list wakes nobody", async () => {
  const transport = recordingTransport();
  const open = new DeviceChannel({ transport, machineId: () => "laptop", localUser: () => "alice" });
  await open.deliver(approval);
  assert.equal(transport.batches[0][0].devices, undefined);
  assert.equal(transport.batches[0][0].sealed, undefined);
  const none = new DeviceChannel({ transport, machineId: () => "laptop", localUser: () => "alice", devices: async () => [] });
  await none.deliver(approval);
  assert.equal(transport.batches.length, 1);
  assert.equal(none.available(), false);
});

test("the channel stops being offered when no device was found, and comes back when one is", async () => {
  let devices = 0;
  const transport = recordingTransport((items) => ({ ok: true, results: items.map(() => ({ ok: true, devices })) }));
  const channel = new DeviceChannel({ transport, localUser: () => "alice" });
  assert.equal(channel.available(), true, "unknown at first");
  await channel.deliver(approval);
  assert.equal(channel.available(), false);
  devices = 1;
  channel.reach = null; // a new phone joined (the next delivery would tell)
  await channel.deliver({ ...approval, id: "appr-2" });
  assert.equal(channel.available(), true);
});

test("a link blink is retried within seconds; a refusal or no account is dropped", async () => {
  const timers = [];
  let fails = 2;
  const transport = recordingTransport((items) => (fails-- > 0 ? new TypeError("fetch failed") : { ok: true, results: items.map(() => ({ ok: true, devices: 1 })) }));
  const channel = new DeviceChannel({ transport, localUser: () => "alice", setTimer: (fn, ms) => { timers.push(ms); setImmediate(fn); return { unref() {} }; } });
  await channel.deliver(approval);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(timers, [2000, 10_000]);
  assert.equal(transport.batches.length, 3);
  assert.equal(channel.queue.length, 0);

  const refused = new DeviceChannel({ transport: recordingTransport(() => Object.assign(new Error("bad"), { status: 400, retry: false })), localUser: () => "alice", setTimer: () => assert.fail("no retry for a refusal") });
  await refused.deliver(approval);
  assert.equal(refused.queue.length, 0);
  const unjoined = new DeviceChannel({ transport: recordingTransport(() => Object.assign(new Error("not joined"), { unavailable: true })), localUser: () => "alice" });
  await unjoined.deliver(approval);
  assert.equal(unjoined.available(), false);
});

test("the router sends an approval to the phone while away and withdraws it on the first answer", async () => {
  const transport = recordingTransport();
  const device = new DeviceChannel({ transport, localUser: () => "alice" });
  const desktop = { id: "desktop", trusted: true, local: true, delivered: [], deliver: async (i) => desktop.delivered.push(i.id), withdraw: async () => {} };
  const presence = new Presence();
  presence.setIdle(true);
  const router = new NotificationRouter({ channels: [desktop, device], presence, settings: () => ({ channels: { approval: ["desktop", "device"] } }), setTimer: () => ({ unref() {} }), clearTimer: () => {} });
  const started = Date.now();
  const view = await router.route({ id: "appr-1", kind: "approval", threadId: "t1", text: "x" });
  assert.deepEqual(view.delivered, ["device"], "away: the phone first");
  assert.equal(transport.batches[0][0].state, "open");
  assert.ok(Date.now() - started < 1000);
  assert.equal(await router.close("appr-1", { status: "approved", channel: "device" }), true);
  assert.equal(transport.batches[1][0].state, "closed");
  // A sensitive approval does not go to an untrusted device channel.
  const sensitive = await router.route({ id: "appr-2", kind: "approval", sensitive: true, threadId: "t1" });
  assert.ok(!sensitive.delivered.includes("device"));
});

test("portal transport posts to the gateway with the agent token; the link transport is preferred", async (t) => {
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      seen.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString()) });
      res.writeHead(req.headers.authorization === "Bearer agent-jwt" ? 200 : 401, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, results: [{ ok: true, devices: 1 }] }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const portal = new PortalHintTransport({ getPortalUrl: async () => `http://127.0.0.1:${server.address().port}/`, readToken: async () => "agent-jwt" });
  const result = await portal.send([{ kind: "approval", id: "a", state: "open" }]);
  assert.equal(result.results[0].devices, 1);
  assert.equal(seen[0].url, "/public/push/v1/machine/hints");
  assert.deepEqual(seen[0].body.items[0].id, "a");
  const noToken = new PortalHintTransport({ getPortalUrl: async () => "http://unused", readToken: async () => null });
  await assert.rejects(noToken.send([]), (e) => e.unavailable);
  const bad = new PortalHintTransport({ getPortalUrl: async () => `http://127.0.0.1:${server.address().port}`, readToken: async () => "wrong" });
  await assert.rejects(bad.send([{ id: "a" }]), (e) => e.status === 401 && e.retry === false);

  const linked = [];
  const link = new AgentLinkHintTransport(async () => ({ sendPushHints: async (items) => { linked.push(items); return { ok: true, results: [] }; } }));
  const both = new FirstAvailableTransport([link, portal]);
  await both.send([{ id: "b" }]);
  assert.equal(linked.length, 1);
  assert.equal(seen.length, 2, "the portal was not used while the link carried it");
  const fallback = new FirstAvailableTransport([new AgentLinkHintTransport(async () => ({})), portal]);
  await fallback.send([{ id: "c" }]);
  assert.equal(seen.length, 3, "no relay yet: straight to the portal");
});

test("an item of one device wakes only that one; finding nobody there says nothing about the others", async () => {
  const transport = recordingTransport((items) => ({ ok: true, results: items.map(() => ({ ok: true, devices: 0 })) }));
  const listed = new DeviceChannel({ transport, devices: async () => [{ deviceId: "iphone" }, { deviceId: "pixel" }] });
  assert.equal(await listed.deliver({ ...approval, deviceId: "pixel" }), false, "the router need not wait");
  assert.deepEqual(transport.batches[0][0].devices, ["pixel"]);
  assert.equal(listed.available(), true);
  await listed.withdraw({ ...approval, deviceId: "pixel" });
  assert.deepEqual(transport.batches[1][0].devices, ["pixel"]);
  await listed.deliver({ ...approval, id: "gone", deviceId: "sold-phone" });
  assert.deepEqual(transport.batches[2][0].devices, ["iphone", "pixel"], "a device that isn't trusted any more is not asked");
  const unlisted = new DeviceChannel({ transport });
  await unlisted.deliver({ ...approval, deviceId: "pixel" });
  assert.deepEqual(transport.batches[3][0].devices, ["pixel"]);
});
