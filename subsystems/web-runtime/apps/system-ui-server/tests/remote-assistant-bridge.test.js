// The MageLink device channel. Channel crypto, the handshake against W5's real
// DeviceTrust (portal-signed ticket, proof over our challenge, consent, revocation), the bridge's
// allow-list, presence-signed approvals, the WebRTC path switch, and the machine agent's pipe.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import {
  RecordCipher, deriveKeys, deviceProofMessage as transcriptProof, generateSigningKey, machineSigMessage, newEphemeral,
  newNonce, sharedSecret, signWith, transcriptHash, verifyWith,
} from "../src/server/ai/remote/DeviceChannelCrypto.js";
import { DevTicketGate, MemoryMachineKey, TrustServiceGate, requestDigest, toJwk } from "../src/server/ai/remote/DeviceChannelTrust.js";
import { MachineChannel, APP_ID } from "../src/server/ai/remote/MachineChannel.js";
import { RemoteAssistantBridge } from "../src/server/ai/remote/RemoteAssistantBridge.js";
import { DeviceChannelRouter } from "../src/server/ai/remote/DeviceChannelRouter.js";
import { REMOTE_METHODS } from "../src/server/ai/remote/RemoteAssistantAllowList.js";
import { DeviceTrust } from "../src/server/devices/trust/DeviceTrust.js";
import { deviceProofMessage as w5Proof, jwkThumbprint, DEVICE_APPROVAL_CONTEXT } from "../src/server/devices/trust/device-proofs.js";

const MACHINE = "machine-0001";
const SUB = "sub-1";
const USER = os.userInfo().username;
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "appmage-dc-"));
const tick = () => new Promise((r) => setTimeout(r, 5));

// ---- a portal (W5's ticket format, device-formats.js) ----------------------------------------
const portal = (() => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
  const keyId = createHash("sha256").update(Buffer.from(raw, "base64")).digest("hex").slice(0, 32);
  return {
    doc: { key: raw, keyId },
    ticket(body) {
      const payload = JSON.stringify(body);
      return { v: 1, kind: "appmage-device-ticket", keyId, payload, signature: sign(null, Buffer.from("appmage-device-ticket:v1\n" + payload), privateKey).toString("base64url") };
    },
  };
})();

function w5Trust({ answer = "allow" } = {}) {
  const trust = new DeviceTrust({
    file: path.join(tmp(), "trusted-devices.json"),
    machine: async () => ({ machineId: MACHINE, subscriptionId: SUB }),
    localUser: () => USER,
    fetchTicketKey: async () => portal.doc,
    ask: async () => (typeof answer === "function" ? answer() : answer),
  });
  return { trust, gate: new TrustServiceGate(async () => trust) };
}

/** A test device: the same steps MageLink runs (the browser test client does them in WebCrypto). */
class TestDevice {
  constructor({ deviceId = `dev_${randomBytes(16).toString("base64url")}`, deviceKey = generateSigningKey("ES256"), presenceKey = generateSigningKey("ES256"), localUser = USER } = {}) {
    Object.assign(this, { deviceId, deviceKey, presenceKey, localUser });
    this.received = [];
  }

  body(overrides = {}) {
    const now = Math.floor(Date.now() / 1000);
    const jwk = toJwk(this.deviceKey.wire);
    return { kind: "appmage-device-ticket", ticketId: `tkt_${randomBytes(8).toString("hex")}`, subscriptionId: SUB, userId: "u1", userEmail: "me@example.test",
      deviceId: this.deviceId, deviceName: "Phone", platform: "android", keyStrength: "strongbox", devicePublicKey: jwk, deviceKeyJkt: jwkThumbprint(jwk),
      presencePublicKey: toJwk(this.presenceKey.wire), machineId: MACHINE, localUser: this.localUser, capabilities: ["assistant"], issuedAt: now, expiresAt: now + 120, ...overrides };
  }

  signedTicket(overrides) { const b = this.body(overrides); this.ticketId = b.ticketId; return portal.ticket(b); }

  stubTicket(overrides = {}) {
    this.ticketId = `stub_${randomBytes(6).toString("hex")}`;
    return { v: 1, kind: "appmage-device-ticket", stub: true, ticketId: this.ticketId, deviceId: this.deviceId, devicePublicKey: this.deviceKey.wire,
      presencePublicKey: this.presenceKey.wire, machineId: MACHINE, localUser: this.localUser, capabilities: ["assistant"], expiresAt: Date.now() + 60_000, ...overrides };
  }

  hello(channelId, ticket = this.signedTicket()) {
    this.channelId = channelId;
    this.eph = newEphemeral();
    this.nonce = newNonce();
    return { t: "hello", v: 1, deviceId: this.deviceId, deviceKey: this.deviceKey.wire, presenceKey: this.presenceKey.wire, eph: this.eph.publicRaw, nonce: this.nonce, ticket };
  }

  /** Takes the machine's accept; returns the auth record to send. */
  accept(accept, { proofKey = this.deviceKey } = {}) {
    this.th = transcriptHash({ channelId: this.channelId, machineId: MACHINE, localUser: this.localUser, deviceId: this.deviceId,
      deviceKey: this.deviceKey.wire.spki, presenceKey: this.presenceKey.wire.spki, deviceEph: this.eph.publicRaw, deviceNonce: this.nonce,
      machineKey: accept.machineKey.spki, machineEph: accept.eph, machineNonce: accept.nonce });
    assert.ok(verifyWith(accept.machineKey, machineSigMessage(this.th), accept.sig), "machine signature verifies");
    const keys = deriveKeys(sharedSecret(this.eph.privateKey, accept.eph), this.th);
    this.out = new RecordCipher(keys.d2m, this.channelId);
    this.in = new RecordCipher(keys.m2d, this.channelId);
    const sig = signWith(proofKey.alg, proofKey.privateKey, transcriptProof({ channelId: this.channelId, machineId: MACHINE, th: this.th }));
    const proof = signWith(proofKey.alg, proofKey.privateKey, w5Proof(this.ticketId, MACHINE, accept.nonce));
    return JSON.stringify(this.out.seal({ t: "auth", sig, proof }));
  }

  record(message) { return JSON.stringify(this.out.seal(message)); }
  open(text) { const m = this.in.open(JSON.parse(text)); this.received.push(m); return m; }

  approval(request, decision, { at = Math.floor(Date.now() / 1000), key = this.presenceKey, digest = requestDigest(request) } = {}) {
    const payload = JSON.stringify({ kind: "appmage-device-approval", deviceId: this.deviceId, machineId: MACHINE, requestId: request.id, requestDigest: digest, at, decision, approvalId: randomBytes(12).toString("base64url") });
    return { v: 1, kind: "appmage-device-approval", payload, signature: signWith(key.alg, key.privateKey, DEVICE_APPROVAL_CONTEXT + payload) };
  }
}

function machineChannel({ gate = w5Trust().gate, localUser = USER } = {}) {
  const sent = [];
  const closed = [];
  const channelId = randomUUID();
  const channel = new MachineChannel({ channelId, machineId: MACHINE, localUser, machineKey: new MemoryMachineKey(), gate,
    send: (t) => sent.push(t), onClose: (reason, message, code) => closed.push({ reason, message, code }) });
  return { channel, sent, closed, channelId };
}

async function handshake(device, mc, ticket) {
  await mc.channel.open(device.hello(mc.channelId, ticket));
  await mc.channel.receive(device.accept(JSON.parse(mc.sent[0])));
}

test("records: round trip, strict order, tampering and another channel all fail", () => {
  const key = Buffer.alloc(32, 7);
  const a = new RecordCipher(key, "c1"), b = new RecordCipher(key, "c1");
  const r0 = a.seal({ hi: 1 }), r1 = a.seal({ hi: 2 });
  assert.throws(() => b.open(r1), /out of order/);
  assert.deepEqual(b.open(r0), { hi: 1 });
  assert.throws(() => b.open(r0), /out of order/, "replay refused");
  const other = new RecordCipher(key, "c2");
  assert.throws(() => other.open(new RecordCipher(key, "c1").seal({ x: 1 })), /authenticate/);
  const flipped = { ...r1, c: Buffer.from(Buffer.from(r1.c, "base64url").map((x, i) => (i === 0 ? x ^ 1 : x))).toString("base64url") };
  assert.throws(() => b.open(flipped), /authenticate/);
  assert.deepEqual(b.open(r1), { hi: 2 });
});

test("transcript refuses a missing or multi-line field", () => {
  const base = { channelId: "c", machineId: "m", localUser: "u", deviceId: "d", deviceKey: "k", presenceKey: "p", deviceEph: "e", deviceNonce: "n", machineKey: "mk", machineEph: "me", machineNonce: "mn" };
  assert.equal(transcriptHash(base).length, 32);
  assert.throws(() => transcriptHash({ ...base, localUser: "a\nb" }), /localUser/);
  assert.throws(() => transcriptHash({ ...base, machineNonce: undefined }), /machineNonce/);
});

test("handshake with W5's DeviceTrust: signed ticket, proof over our challenge, consent, then ready", async () => {
  const device = new TestDevice();
  const mc = machineChannel();
  let ready = null;
  mc.channel.onReady = (info) => { ready = info; };
  await handshake(device, mc);
  assert.equal(mc.channel.state, "ready", JSON.stringify(mc.closed));
  const waiting = device.open(mc.sent[1]);
  assert.deepEqual(waiting, { t: "waiting", for: "person", timeoutMs: 60_000 }, "the device is told that a person here is being asked");
  const msg = device.open(mc.sent[2]);
  assert.deepEqual([msg.t, msg.appId, msg.ticketVerified], ["ready", APP_ID, true]);
  assert.equal(ready.deviceId, device.deviceId);
});

test("handshake: EdDSA device keys work too", async () => {
  const device = new TestDevice({ deviceKey: generateSigningKey("EdDSA"), presenceKey: generateSigningKey("EdDSA") });
  const mc = machineChannel();
  await handshake(device, mc);
  assert.equal(mc.channel.state, "ready", JSON.stringify(mc.closed));
});

test("handshake: wrong user, machine, capability, expired, forged, reused or other-device tickets are refused", async () => {
  const device = new TestDevice();
  const { gate } = w5Trust();
  const forged = device.signedTicket();
  const cases = [
    device.signedTicket({ localUser: "someone-else" }), device.signedTicket({ machineId: "other-machine" }), device.signedTicket({ capabilities: ["terminal"] }),
    device.signedTicket({ expiresAt: Math.floor(Date.now() / 1000) - 5 }),
    { ...forged, payload: forged.payload.replace('"capabilities":["assistant"]', '"capabilities":["assistant","terminal"]') },
  ];
  for (const ticket of cases) {
    const mc = machineChannel({ gate });
    await handshake(device, mc, ticket);
    assert.equal(mc.channel.state, "closed");
    assert.equal(mc.closed[0].reason, "refused", mc.closed[0].message);
  }
  const used = device.signedTicket();
  const first = machineChannel({ gate });
  await handshake(device, first, used);
  assert.equal(first.channel.state, "ready", JSON.stringify(first.closed));
  const again = machineChannel({ gate });
  await handshake(device, again, used);
  assert.match(again.closed[0].message, /already used/);
  const other = new TestDevice();
  const stolen = device.signedTicket();
  const mc = machineChannel({ gate });
  const id = device.ticketId;
  other.ticketId = id;
  await mc.channel.open(other.hello(mc.channelId, stolen));
  await mc.channel.receive(other.accept(JSON.parse(mc.sent[0])));
  assert.equal(mc.channel.state, "closed", "another device's ticket");
});

test("handshake: the person saying no, a proof by another key, or a call before auth all close", async () => {
  const no = machineChannel({ gate: w5Trust({ answer: "deny" }).gate });
  await handshake(new TestDevice(), no);
  assert.deepEqual([no.closed[0].reason, no.closed[0].code], ["refused", "DEVICE_NOT_ALLOWED"]);

  const d = new TestDevice();
  const mc = machineChannel();
  await mc.channel.open(d.hello(mc.channelId));
  await mc.channel.receive(d.accept(JSON.parse(mc.sent[0]), { proofKey: generateSigningKey() }));
  assert.equal(mc.channel.state, "closed");

  const d2 = new TestDevice();
  const m2 = machineChannel();
  await m2.channel.open(d2.hello(m2.channelId));
  d2.accept(JSON.parse(m2.sent[0]));
  d2.out = new RecordCipher(d2.out.key, m2.channelId);
  await m2.channel.receive(d2.record({ t: "call", id: 1, method: "AiAgentRpc.listThreads" }));
  assert.equal(m2.channel.state, "closed");
});

test("handshake: waiting is sent before the person answers, and only when one is asked", async () => {
  let answer;
  const { gate } = w5Trust({ answer: () => new Promise((resolve) => { answer = resolve; }) });
  const device = new TestDevice();
  const mc = machineChannel({ gate });
  const done = handshake(device, mc);
  for (let i = 0; i < 200 && !answer; i++) await tick();
  assert.equal(mc.sent.length, 2, "told while the question is still open");
  assert.equal(device.open(mc.sent[1]).t, "waiting");
  answer("allow");
  await done;
  assert.equal(device.open(mc.sent[2]).t, "ready");
  const next = machineChannel({ gate });
  await handshake(device, next);
  assert.equal(device.open(next.sent[1]).t, "ready", "a device that is already allowed waits for nobody");
});

test("handshake: a question that could not be shown is not a refusal", async () => {
  const mc = machineChannel({ gate: w5Trust({ answer: async () => { throw new Error("locked"); } }).gate });
  await handshake(new TestDevice(), mc);
  assert.deepEqual([mc.closed[0].reason, mc.closed[0].code], ["not-asked", "DEVICE_QUESTION_NOT_SHOWN"]);
});

test("handshake: on a locked screen the device gets a code and a text it can show", async () => {
  const mc = machineChannel({ gate: w5Trust({ answer: async () => { throw Object.assign(new Error("not shown"), { code: "QUESTION_NOT_SHOWN", reason: "SESSION_LOCKED" }); } }).gate });
  await handshake(new TestDevice(), mc);
  assert.deepEqual([mc.closed[0].reason, mc.closed[0].code, mc.closed[0].message], ["refused", "DEVICE_SCREEN_LOCKED", "This computer is locked. Unlock it, then try again."]);
});

test("handshake: a device that left while the person was asked never becomes ready", async () => {
  let answer;
  const { gate, trust } = w5Trust({ answer: () => new Promise((resolve) => { answer = resolve; }) });
  const mc = machineChannel({ gate });
  let ready = false;
  mc.channel.onReady = () => { ready = true; };
  const done = handshake(new TestDevice(), mc);
  for (let i = 0; i < 200 && !answer; i++) await tick();
  mc.channel.close("closed");
  answer("allow");
  await done;
  assert.deepEqual([mc.channel.state, ready], ["closed", false]);
  assert.equal([...trust.live.values()].reduce((n, set) => n + set.size, 0), 0, "nothing stays attached");
});

test("router: the refusal's code reaches the manager; anything else in its place does not", async () => {
  const sent = [];
  const router = new DeviceChannelRouter({ send: (f) => sent.push(f), machineId: () => MACHINE });
  const link = { channels: new Set(["c-1", "c-2"]) };
  router._fromSession(1500, link, { type: "close", channelId: "c-1", reason: "refused", code: "DEVICE_NOT_ALLOWED" });
  router._fromSession(1500, link, { type: "close", channelId: "c-2", reason: "refused", code: "<b>x</b>" });
  assert.equal(sent[0].code, "DEVICE_NOT_ALLOWED");
  assert.equal("code" in sent[1], false);
});

test("revocation through DeviceTrust closes a live channel at once", async () => {
  const { trust, gate } = w5Trust();
  const device = new TestDevice();
  const mc = machineChannel({ gate });
  await handshake(device, mc);
  assert.equal(mc.channel.state, "ready");
  await trust.markRevoked(device.deviceId, { reason: "lost", at: new Date().toISOString() });
  assert.equal(mc.channel.state, "closed");
  assert.equal(mc.closed[0].reason, "revoked");
});

test("dev tickets: only through the dev gate, with a proof, reported as not verified; a changed key is refused", async () => {
  const gate = new DevTicketGate({ file: path.join(tmp(), "dev.json") });
  const device = new TestDevice();
  const mc = machineChannel({ gate });
  await handshake(device, mc, device.stubTicket());
  assert.equal(mc.channel.state, "ready", JSON.stringify(mc.closed));
  assert.equal(device.open(mc.sent[1]).ticketVerified, false);
  const real = machineChannel();
  await handshake(device, real, device.stubTicket());
  assert.equal(real.channel.state, "closed", "the real gate refuses a stub ticket");
  const impostor = new TestDevice({ deviceId: device.deviceId });
  const m3 = machineChannel({ gate });
  await handshake(impostor, m3, impostor.stubTicket());
  assert.match(m3.closed[0].message, /key changed/);
});

// ---- the bridge over a real unix socket, through the machine agent's router --------------------

function fakeAppServer(trust) {
  const handlers = new Map();
  const calls = [];
  const contexts = [];
  const approvals = [
    { id: "ap-0000000001", threadId: "t1", toolName: "send_email", description: "Send an email", status: "pending" },
    { id: "ap-0000000root", threadId: "t1", toolName: "run_shell_command", description: "sudo", status: "pending", elevation: "agent.run-privileged" },
  ];
  const store = new AsyncLocalStorage(); // as the real one: it holds over an await
  const contextManager = { run: (ctx, fn) => store.run(ctx, fn), get: (k) => store.getStore()?.[k] };
  const io = {
    on: (t, h) => { if (!handlers.has(t)) handlers.set(t, new Set()); handlers.get(t).add(h); },
    off: (t, h) => handlers.get(t)?.delete(h),
    emit: (t, d) => { for (const h of handlers.get(t) || []) h(d); },
  };
  const service = {
    startAgain: async () => {},
    converse: async (threadId, message, options) => {
      contexts.push(store.getStore());
      calls.push(["converse", threadId, message, options]);
      io.emit("agent:stream-delta", { threadId, delta: "Hel" });
      io.emit("agent:stream-delta", { threadId, delta: "lo" });
      io.emit("agent:approval-request", approvals[0]);
      io.emit("not-forwarded", { secret: true });
      return { type: "reply", content: "Hello" };
    },
    reportViewing: (viewer, state) => { calls.push(["reportViewing", viewer, state]); return { ok: true }; },
    viewerGone: (viewer) => { calls.push(["viewerGone", viewer]); },
    turnOrigins: { devices: {}, belongsTo(origin, deviceId) { this.devices[origin] = deviceId; } },
    stopTurnsFrom: async (origins) => { calls.push(["stopTurnsFrom", origins]); return { stopped: 2 }; },
    listThreads: async () => [{ id: "t1" }],
    listApprovalRequests: async () => approvals,
    answerApproval: async (approvalId, approved, options) => { calls.push(["answerApproval", approvalId, approved, options]); return { ok: true, status: approved ? "approved" : "denied" }; },
    setThreadRunMode: async (threadId, mode) => { calls.push(["setThreadRunMode", threadId, mode]); return { mode }; },
    setThreadPermissionProfile: async (threadId, profileId) => { calls.push(["setThreadPermissionProfile", threadId, profileId]); return { profileId }; },
    setThreadFlag: async (threadId, flag, value) => { calls.push(["setThreadFlag", threadId, flag, value]); return { success: true }; },
    renameThread: async (threadId, title) => { calls.push(["renameThread", threadId, title]); return { success: true }; },
    getAgentConfig: async () => ({ providerKeys: { openai: "sk-secret" }, assistantAvailable: true, chatAvailable: true, voiceMode: { available: true, missing: [] }, sttAvailable: true }),
    settingsStore: { read: async () => ({}) },
  };
  const services = { AIAgentService: service, DeviceTrustService: trust, OSNotificationService: { addNotification: async (n) => { calls.push(["notify", n.text]); } } };
  return { appServer: { io, getService: async (n) => services[n], getContextManager: () => contextManager }, calls, contexts, approvals };
}

class FakePeer extends EventEmitter {
  constructor() {
    super();
    this.stdin = new PassThrough(); this.stdout = new PassThrough(); this.stderr = new PassThrough(); this.lines = [];
    this.stdin.on("data", (d) => this.lines.push(...String(d).trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))));
  }
  say(m) { this.stdout.write(JSON.stringify(m) + "\n"); }
  kill() { this.emit("exit", 0); }
}

async function connected({ allowDevTickets = false, stub = false, ticket = null, voiceSessionFactory = null, uploadDir = null } = {}) {
  const dir = tmp();
  const uid = os.userInfo().uid;
  fs.mkdirSync(path.join(dir, String(uid)));
  const passwd = path.join(dir, "passwd");
  fs.writeFileSync(passwd, `${USER}:x:${uid}:${uid}::/home/${USER}:/bin/sh\n`);
  const { trust } = w5Trust();
  const fake = fakeAppServer(trust);
  const peers = [];
  const bridge = new RemoteAssistantBridge(fake.appServer, {
    socketPath: path.join(dir, String(uid), "device-channel.sock"), machineKey: new MemoryMachineKey(), localUser: USER,
    allowDevTickets, devGate: new DevTicketGate({ file: path.join(dir, "dev.json") }), rtcPeer: () => { const p = new FakePeer(); peers.push(p); return p; },
    voiceSessionFactory, uploadDir: uploadDir || path.join(dir, "Uploads"),
  });
  await bridge.start();
  const toManager = [];
  const router = new DeviceChannelRouter({ send: (f) => { toManager.push(f); return true; }, machineId: () => MACHINE, sessionRoot: dir, passwdPath: passwd });
  const device = new TestDevice();
  const channelId = randomUUID();
  const frames = () => toManager.filter((f) => f.type === "device-channel-frame" && f.channelId === channelId);
  const iceServers = [{ urls: ["stun:stun.example.test:3478"] }, { urls: ["turn:turn.example.test:3478"], username: "u", credential: "c" }];
  await router.handle({ type: "device-channel-open", channelId, localUser: USER, deviceId: device.deviceId, iceServers, hello: device.hello(channelId, stub ? device.stubTicket() : device.signedTicket(ticket || undefined)) });
  for (let i = 0; i < 200 && !frames().length && !toManager.some((f) => f.type === "device-channel-close"); i++) await tick();
  const c = { bridge, router, device, fake, toManager, channelId, peers, frames, trust };
  c.stop = async () => { router.stop(); await bridge.stop(); };
  if (!frames().length) return c;
  await router.handle({ type: "device-channel-frame", channelId, data: device.accept(JSON.parse(frames()[0].data)) });
  // A first connection says {t:"waiting"} before {t:"ready"}.
  let seen = 1;
  let ready = false;
  for (let i = 0; i < 2000 && !ready; i++) {
    if (frames().length > seen) ready = device.open(frames()[seen++].data).t === "ready";
    else await tick();
  }
  if (!ready) {
    await c.stop(); // a refused handshake must fail the test, not leave the socket holding the run open
    assert.fail(`no ready record: ${JSON.stringify(toManager.filter((f) => f.type === "device-channel-close"))}`);
  }
  c.drain = () => { while (frames().length > seen) device.open(frames()[seen++].data); };
  c.send = (message) => router.handle({ type: "device-channel-frame", channelId, data: device.record(message) });
  c.call = async (id, method, params) => {
    await c.send({ t: "call", id, method, params });
    for (let i = 0; i < 400; i++) {
      c.drain();
      const result = device.received.find((m) => m.t === "result" && m.id === id);
      if (result) return result;
      await tick();
    }
    throw new Error(`no result for ${method}`);
  };
  return c;
}

test("bridge: chat runs as the user with MageLink's app id; streaming and approval events arrive, others do not", async () => {
  const c = await connected();
  try {
    const result = await c.call(1, "AiAgentRpc.chat", { threadId: "t1", message: "hi" });
    assert.equal(result.ok, true);
    assert.equal(result.result.content, "Hello");
    assert.deepEqual([c.fake.contexts[0].appId, c.fake.contexts[0].deviceId, c.fake.contexts[0].osUser.username], [APP_ID, c.device.deviceId, USER]);
    const events = c.device.received.filter((m) => m.t === "event");
    assert.deepEqual(events.map((m) => m.topic), ["agent:stream-delta", "agent:stream-delta", "agent:approval-request"]);
    assert.equal(events[2].requestDigest, requestDigest(c.fake.approvals[0]), "the approval card carries what the device signs");
  } finally { await c.stop(); }
});

test("bridge: anything off the allow-list, or with bad params, is refused", async () => {
  const c = await connected();
  try {
    for (const method of ["AiAgentRpc.saveAgentSettings", "AiAgentRpc.saveProviderKey", "TerminalRpc.open", "constructor", "__proto__"]) {
      const r = await c.call(method, method, {});
      assert.equal(r.error.code, "NOT_ALLOWED", method);
    }
    assert.equal((await c.call(9, "AiAgentRpc.chat", { threadId: "t1" })).error.code, "INVALID_ARGS");
    assert.ok(!Object.keys(REMOTE_METHODS).some((m) => /save|Key|Policy|Settings|Config|Account|Provider/.test(m)), "no settings, account or key methods on the list");
  } finally { await c.stop(); }
});

test("bridge: approvals need the presence key's envelope for that request, once; they go to the router as channel device", async () => {
  const c = await connected();
  try {
    const [req, root] = c.fake.approvals;
    const ok = await c.call(1, "AiAgentRpc.answerApproval", { approvalId: req.id, approval: c.device.approval(req, "allow") });
    assert.equal(ok.ok, true, JSON.stringify(ok.error));
    assert.deepEqual(c.fake.calls.at(-1), ["answerApproval", req.id, true, { channel: "device" }]);
    const n = c.fake.calls.length;
    const byDeviceKey = await c.call(2, "AiAgentRpc.answerApproval", { approvalId: req.id, approval: c.device.approval(req, "allow", { key: c.device.deviceKey }) });
    assert.equal(byDeviceKey.error.code, "APPROVAL_INVALID");
    const otherRequest = await c.call(3, "AiAgentRpc.answerApproval", { approvalId: req.id, approval: c.device.approval(req, "allow", { digest: "0".repeat(64) }) });
    assert.equal(otherRequest.error.code, "APPROVAL_INVALID");
    const stale = await c.call(4, "AiAgentRpc.answerApproval", { approvalId: req.id, approval: c.device.approval(req, "deny", { at: Math.floor(Date.now() / 1000) - 3600 }) });
    assert.equal(stale.error.code, "APPROVAL_EXPIRED");
    const env = c.device.approval(req, "deny");
    assert.equal((await c.call(5, "AiAgentRpc.answerApproval", { approvalId: req.id, approval: env })).ok, true);
    assert.equal((await c.call(6, "AiAgentRpc.answerApproval", { approvalId: req.id, approval: env })).error.code, "APPROVAL_REUSED");
    assert.equal(c.fake.calls.length, n + 1);
    assert.equal((await c.call(7, "AiAgentRpc.resumeToolApproval", { approvalId: root.id, approval: c.device.approval(root, "allow") })).error.code, "NEEDS_MACHINE");
    assert.equal((await c.call(8, "AiAgentRpc.resumeToolApproval", { approvalId: root.id, approval: c.device.approval(root, "deny") })).ok, true);
  } finally { await c.stop(); }
});

test("bridge: WebRTC offer goes to the peer with the ICE servers; after both switches records go peer to peer", async () => {
  const c = await connected();
  try {
    await c.send({ t: "rtc", kind: "offer", sdp: "v=0 offer" });
    for (let i = 0; i < 100 && !c.peers[0]?.lines.length; i++) await tick();
    const peer = c.peers[0];
    assert.equal(peer.lines[0].t, "offer");
    assert.deepEqual(peer.lines[0].iceServers.map((s) => s.urls[0]), ["stun:stun.example.test:3478", "turn:turn.example.test:3478"]);
    peer.say({ t: "answer", sdp: "v=0 answer" });
    peer.say({ t: "ice", candidate: "candidate:1 1 udp 1 192.0.2.1 5000 typ host", sdpMLineIndex: 0 });
    for (let i = 0; i < 100 && c.device.received.filter((m) => m.t === "rtc").length < 2; i++) { c.drain(); await tick(); }
    assert.deepEqual(c.device.received.filter((m) => m.t === "rtc").map((m) => m.kind), ["answer", "ice"]);
    // The data channel opens on the machine; nothing switches until the device has switched.
    peer.say({ t: "open" });
    await tick(); await tick();
    c.drain();
    assert.ok(!c.device.received.some((m) => m.t === "switch"), "the machine waits for the device");
    // The device's switch (its last relay record), then a call on the data channel.
    await c.router.handle({ type: "device-channel-frame", channelId: c.channelId, data: c.device.record({ t: "switch" }) });
    for (let i = 0; i < 100 && !c.device.received.some((m) => m.t === "switch"); i++) { c.drain(); await tick(); }
    assert.ok(c.device.received.some((m) => m.t === "switch"), "the machine's switch is its last relay record");
    const relayCount = c.frames().length;
    peer.say({ t: "message", data: c.device.record({ t: "call", id: 77, method: "AiAgentRpc.listThreads" }) });
    let result = null;
    for (let i = 0; i < 200 && !result; i++) {
      await tick();
      for (const l of peer.lines.filter((x) => x.t === "send")) { const m = c.device.open(l.data); if (m.t === "result") result = m; }
      peer.lines = peer.lines.filter((x) => x.t !== "send");
    }
    assert.equal(result?.id, 77);
    assert.deepEqual(result.result, [{ id: "t1" }]);
    assert.equal(c.frames().length, relayCount, "nothing more on the relay");
    // A relay record after the switch is refused.
    await c.router.handle({ type: "device-channel-frame", channelId: c.channelId, data: c.device.record({ t: "call", id: 78, method: "AiAgentRpc.listThreads" }) });
    for (let i = 0; i < 100 && !c.toManager.some((f) => f.type === "device-channel-close"); i++) await tick();
    assert.equal(c.toManager.find((f) => f.type === "device-channel-close")?.reason, "bad-record");
  } finally { await c.stop(); }
});

test("bridge: dev tickets are refused unless the machine allows them", async () => {
  const off = await connected({ stub: true });
  try {
    assert.equal(off.toManager.find((f) => f.type === "device-channel-close")?.message, "This machine does not accept development tickets.");
  } finally { await off.stop(); }
  const on = await connected({ stub: true, allowDevTickets: true });
  try {
    assert.equal((await on.call(1, "AiAgentRpc.listThreads", {})).ok, true);
  } finally { await on.stop(); }
});

test("router: no running session answers no-session with a remote-login offer; root and bad names are refused", async () => {
  const dir = tmp();
  const passwd = path.join(dir, "passwd");
  fs.writeFileSync(passwd, "alice:x:1500:1500::/home/alice:/bin/sh\nroot:x:0:0::/root:/bin/sh\n");
  const sent = [];
  const router = new DeviceChannelRouter({ send: (f) => sent.push(f), machineId: () => MACHINE, sessionRoot: dir, passwdPath: passwd });
  await router.handle({ type: "device-channel-open", channelId: randomUUID(), localUser: "alice", hello: {} });
  assert.deepEqual({ reason: sent[0].reason, remoteLogin: sent[0].remoteLogin }, { reason: "no-session", remoteLogin: true });
  await router.handle({ type: "device-channel-open", channelId: randomUUID(), localUser: "root", hello: {} });
  assert.equal(sent[1].reason, "refused");
  await router.handle({ type: "device-channel-open", channelId: randomUUID(), localUser: "../etc", hello: {} });
  assert.equal(sent[2].reason, "refused");
});

test("router: a device-revoked notice reaches every running session's DeviceTrustService", async () => {
  const c = await connected();
  try {
    let got = null;
    c.trust.handleRevocation = async (payload) => { got = payload; return { ok: true, deviceId: "dev_x" }; };
    assert.equal(await c.router.broadcast({ type: "device-revoked", payload: { notice: { v: 1 } } }), 1);
    for (let i = 0; i < 100 && !got; i++) await tick();
    assert.deepEqual(got, { notice: { v: 1 } });
  } finally { await c.stop(); }
});

test("bridge: a channel for another local user is refused by the session itself", async () => {
  const c = await connected();
  try {
    const { encodeFrame, FrameDecoder } = await import("../src/server/ai/remote/LocalFrames.js");
    const net = await import("node:net");
    const got = [];
    const decoder = new FrameDecoder((m) => got.push(m));
    const conn = net.createConnection(c.bridge.socketPath);
    conn.on("data", (d) => decoder.push(d));
    await new Promise((r) => conn.once("connect", r));
    const id = randomUUID();
    conn.write(encodeFrame({ type: "open", channelId: id, localUser: "not-" + USER, machineId: MACHINE, hello: new TestDevice().hello(id) }));
    for (let i = 0; i < 100 && !got.length; i++) await tick();
    assert.deepEqual([got[0].type, got[0].reason], ["close", "refused"]);
    conn.destroy();
  } finally { await c.stop(); }
});

test("data channel: a record over 16 KiB goes in pieces and comes back whole", async () => {
  const { fragment, Defragmenter, RTC_FRAGMENT } = await import("../src/server/ai/remote/RemoteAssistantBridge.js");
  const big = JSON.stringify({ t: "r", n: 3, c: "x".repeat(RTC_FRAGMENT * 3 + 17) });
  const pieces = fragment(big);
  assert.equal(pieces.length, 4);
  assert.ok(pieces.every((p) => p.length < RTC_FRAGMENT + 100));
  const d = new Defragmenter();
  const out = pieces.map((p) => d.push(p));
  assert.deepEqual(out.slice(0, 3), [null, null, null]);
  assert.equal(out[3], big);
  assert.equal(d.push('{"t":"r","n":4,"c":"y"}'), '{"t":"r","n":4,"c":"y"}', "a small record passes as is");
});

test("bridge: the Assistant window's thread menu works from a device; capabilities never carry settings", async () => {
  const c = await connected();
  try {
    assert.equal((await c.call(1, "AiAgentRpc.renameThread", { threadId: "t1", title: "Trip" })).ok, true);
    assert.equal((await c.call(2, "AiAgentRpc.setThreadFlag", { threadId: "t1", flag: "noMemory", value: true })).ok, true);
    assert.equal((await c.call(3, "AiAgentRpc.setThreadFlag", { threadId: "t1", flag: "secret", value: true })).error.code, "INVALID_ARGS");
    assert.deepEqual(c.fake.calls.slice(-2), [["renameThread", "t1", "Trip"], ["setThreadFlag", "t1", "noMemory", true]]);
    const caps = await c.call(4, "AiAgentRpc.getAgentCapabilities", {});
    assert.equal(caps.result.remoteVoice, true);
    assert.ok(!JSON.stringify(caps.result).includes("sk-secret"), "no provider keys");
  } finally { await c.stop(); }
});

test("bridge: auto run mode and permission profiles need a portal-verified device", async () => {
  const dev = await connected({ allowDevTickets: true, stub: true });
  try {
    assert.equal((await dev.call(1, "AiAgentRpc.setThreadRunMode", { threadId: "t1", mode: "auto" })).error.code, "NEEDS_VERIFIED_DEVICE");
    assert.equal((await dev.call(2, "AiAgentRpc.setThreadPermissionProfile", { threadId: "t1", profileId: "open" })).error.code, "NEEDS_VERIFIED_DEVICE");
    assert.equal((await dev.call(3, "AiAgentRpc.setThreadRunMode", { threadId: "t1", mode: "locked" })).ok, true, "narrowing is always fine");
  } finally { await dev.stop(); }
  const c = await connected();
  try {
    assert.equal((await c.call(1, "AiAgentRpc.setThreadRunMode", { threadId: "t1", mode: "auto" })).ok, true);
  } finally { await c.stop(); }
});

// MageLink's web build ("chat with agent from MageLink is not working"). A
// browser device has a portal-signed ticket for its non-exportable key but no presence key: it
// reaches the Assistant (the machine's own consent rules still apply) and can never approve a
// step or widen what the Assistant runs unasked. Before this, every web ticket was a stub that a
// production machine refused.
const BROWSER_TICKET = { presencePublicKey: null, presenceKeyJkt: null, platform: "web", keyStrength: "software", deviceName: "Firefox on Linux" };

test("handshake: a browser ticket without a presence key is verified and reports no approvals", async () => {
  const device = new TestDevice();
  const mc = machineChannel();
  await handshake(device, mc, device.signedTicket(BROWSER_TICKET));
  assert.equal(mc.channel.state, "ready", JSON.stringify(mc.closed));
  assert.equal(device.open(mc.sent[1]).t, "waiting");
  const msg = device.open(mc.sent[2]);
  assert.deepEqual([msg.t, msg.ticketVerified, msg.approvals], ["ready", true, false]);
  assert.equal(mc.channel.device.presenceKey, null, "the page's own presence key is never trusted");
  const phone = new TestDevice();
  const mc2 = machineChannel();
  await handshake(phone, mc2);
  phone.open(mc2.sent[1]);
  assert.equal(phone.open(mc2.sent[2]).approvals, true, "a device with a presence key may approve");
});

test("bridge: a browser device chats as the user but cannot approve or widen the run mode", async () => {
  const c = await connected({ ticket: BROWSER_TICKET });
  try {
    assert.ok(c.frames().length >= 2, JSON.stringify(c.toManager.filter((f) => f.type === "device-channel-close")));
    const reply = await c.call(1, "AiAgentRpc.chat", { threadId: "t1", message: "hi" });
    assert.equal(reply.ok, true, JSON.stringify(reply.error));
    const [req] = c.fake.approvals;
    const ans = await c.call(2, "AiAgentRpc.answerApproval", { approvalId: req.id, approval: c.device.approval(req, "allow") });
    assert.equal(ans.error.code, "APPROVAL_INVALID");
    assert.equal(c.fake.calls.some((x) => x[0] === "answerApproval"), false);
    assert.equal((await c.call(3, "AiAgentRpc.setThreadRunMode", { threadId: "t1", mode: "auto" })).error.code, "NEEDS_VERIFIED_DEVICE");
    assert.equal((await c.call(4, "AiAgentRpc.setThreadRunMode", { threadId: "t1", mode: "locked" })).ok, true, "narrowing is always fine");
  } finally { await c.stop(); }
});

test("bridge: an attachment arrives in pieces under Uploads with a safe name; out-of-order pieces are refused", async () => {
  const uploadDir = tmp();
  const c = await connected({ uploadDir });
  try {
    const body = Buffer.from("hello attachment world");
    const a = body.subarray(0, 10).toString("base64");
    const b = body.subarray(10).toString("base64");
    const p = { uploadId: "upload-0001", name: "../../etc/.bashrc", total: 2, size: body.length };
    assert.equal((await c.call(1, "AiAgentRpc.uploadAttachment", { ...p, index: 0, dataBase64: a })).result.received, 10);
    const done = await c.call(2, "AiAgentRpc.uploadAttachment", { ...p, index: 1, dataBase64: b });
    assert.equal(done.ok, true, JSON.stringify(done.error));
    assert.equal(path.dirname(done.result.path), uploadDir);
    assert.equal(path.basename(done.result.path), "bashrc");
    assert.equal(fs.readFileSync(done.result.path, "utf8"), "hello attachment world");
    const skip = await c.call(3, "AiAgentRpc.uploadAttachment", { ...p, uploadId: "upload-0002", index: 1, dataBase64: b });
    assert.equal(skip.error.code, "INVALID_ARGS");
    const big = await c.call(4, "AiAgentRpc.uploadAttachment", { ...p, uploadId: "upload-0003", size: 3, total: 1, index: 0, dataBase64: a });
    assert.equal(big.error.code, "INVALID_ARGS");
    assert.deepEqual(fs.readdirSync(uploadDir).sort(), ["bashrc"], "no part files left");
  } finally { await c.stop(); }
});

test("bridge: voice mode feeds the machine's voice session and returns its audio and events", async () => {
  const sessions = [];
  const voiceSessionFactory = (appServer, socket, agentConfig, context) => {
    const s = { socket, context, heard: [], isStopped: false, agentConfig: { name: "Assistant" },
      start: async () => { socket.emit("agentResponse", { type: "status", status: "idle" }); },
      receiveAudio: (d) => { s.heard.push(d); socket.emit("audio_out", { audio: "UkVQTFk=" }); socket.emit("agentResponse", { type: "voice_transcript", speaker: "user", text: "hi", isFinal: true }); },
      stop: async () => { s.isStopped = true; socket.emit("voice_session_ended"); } };
    sessions.push(s);
    return s;
  };
  const c = await connected({ voiceSessionFactory });
  try {
    assert.equal((await c.call(1, "RemoteVoice.start", { threadId: "t1" })).result.input.rate, 16000);
    assert.equal(sessions[0].context.threadId, "t1");
    await c.send({ t: "audio", d: "AAAA" });
    for (let i = 0; i < 100 && !c.device.received.some((m) => m.t === "voice" && m.kind === "audio"); i++) { c.drain(); await tick(); }
    assert.deepEqual(sessions[0].heard, ["AAAA"]);
    assert.equal(c.device.received.find((m) => m.t === "voice" && m.kind === "audio").d, "UkVQTFk=");
    assert.ok(c.device.received.some((m) => m.t === "voice" && m.data?.type === "voice_transcript"));
    await c.call(2, "RemoteVoice.mute", { muted: true });
    await c.send({ t: "audio", d: "BBBB" });
    await tick(); await tick();
    assert.deepEqual(sessions[0].heard, ["AAAA"], "muted audio is dropped");
    await c.call(3, "RemoteVoice.stop", {});
    c.drain();
    assert.ok(sessions[0].isStopped);
    assert.ok(c.device.received.some((m) => m.t === "voice" && m.kind === "ended"));
  } finally { await c.stop(); }
});

test("bridge: a channel closed as revoked ends its turns and says so once; a dropped one does neither", async () => {
  for (const [reason, ends] of [["revoked", true], ["machine-offline", false], ["closed", false]]) {
    const c = await connected();
    try {
      await c.call(1, "AiAgentRpc.chat", { threadId: "t1", message: "hi" });
      assert.equal(c.fake.calls[0][3].origin, c.channelId, "the turn is the channel's");
      c.bridge.dropped.set(c.device.deviceId, ["chan-before"]); // the same phone, before its connection dropped
      await c.router.handle({ type: "device-channel-close", channelId: c.channelId, reason });
      for (let i = 0; i < 200 && (c.bridge.channels.size || (ends && !c.fake.calls.some((x) => x[0] === "notify"))); i++) await tick();
      assert.deepEqual(c.fake.calls.filter((x) => x[0] === "stopTurnsFrom"), ends ? [["stopTurnsFrom", [c.channelId, "chan-before"]]] : [], reason);
      const said = c.fake.calls.filter((x) => x[0] === "notify");
      assert.equal(said.length, ends ? 1 : 0, reason);
      if (ends) assert.match(said[0][1], /no longer has access to this computer, so the Assistant stopped/);
    } finally { await c.stop(); }
  }
});

test("a device learns that something is written and not sent, never what", async () => {
  const threads = [{ threadId: "t1", title: "Trip", draft: "I never told anybody" }, { threadId: "t2", title: "Tax", draft: null }];
  const svc = { listThreads: async () => threads, listThreadPage: async () => ({ threads, total: 2 }) };
  const page = await REMOTE_METHODS["AiAgentRpc.listThreadPage"].run(svc, {});
  for (const list of [page.threads, await REMOTE_METHODS["AiAgentRpc.listThreads"].run(svc)]) {
    assert.deepEqual(list.map((t) => [t.title, t.draft]), [["Trip", true], ["Tax", null]]);
  }
  assert.equal(page.total, 2);
  for (const method of ["AiAgentRpc.getDraft", "AiAgentRpc.saveDraft"]) assert.equal(REMOTE_METHODS[method], undefined);
});

test("bridge: a phone says what it shows for its own channel only, and that ends with the channel", async () => {
  const c = await connected();
  const viewer = `device:${c.channelId}`, viewing = () => c.fake.calls.filter(([name]) => /view/iu.test(name));
  try {
    const shown = { threadId: "t1", visible: true, focused: true };
    assert.equal((await c.call(1, "AiAgentRpc.reportViewing", shown)).ok, true);
    assert.deepEqual(viewing(), [["reportViewing", viewer, { ...shown, deviceId: c.device.deviceId }]]);
    assert.deepEqual((await c.fake.appServer.getService("AIAgentService")).turnOrigins.devices, { [c.channelId]: c.device.deviceId });
    for (const forged of [{ deviceId: "another" }, { viewerId: "local" }]) {
      assert.equal((await c.call(`f${Object.keys(forged)[0]}`, "AiAgentRpc.reportViewing", { ...shown, ...forged })).error.code, "INVALID_ARGS");
    }
    await c.router.handle({ type: "device-channel-close", channelId: c.channelId, reason: "closed" });
    for (let i = 0; i < 200 && viewing().length < 2; i++) await tick();
    assert.deepEqual(viewing()[1], ["viewerGone", viewer]);
  } finally { await c.stop(); }
});
