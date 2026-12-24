// This machine's own trusted-device list for MageLink. A portal-signed ticket alone never
// lets a device in: the device must prove its key over our challenge, and the key must be the one
// this machine pinned when a person here allowed it. Revocation closes live sessions at once.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { DeviceTrust } from "../src/server/devices/trust/DeviceTrust.js";
import DeviceTrustService from "../src/server/services/DeviceTrustService.js";
import { recordLinkedLogin } from "../src/server/helpers/linked-login.js";
import { questionNotShown } from "../src/server/desktop/PersonQuestion.js";
import { CONTEXTS, DEVICE_APPROVAL_CONTEXT, deviceProofMessage, jwkThumbprint } from "../src/server/devices/trust/device-proofs.js";

const b64u = (v) => Buffer.from(v).toString("base64url");

// ── the portal's ticket key, as OSPortal's DeviceKeyVault/device-formats.js sign ──
function portal() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const der = publicKey.export({ format: "der", type: "spki" });
  const key = der.subarray(der.length - 32).toString("base64");
  const keyId = createHash("sha256").update(Buffer.from(key, "base64")).digest("hex").slice(0, 32);
  const seal = (body) => {
    const payload = JSON.stringify(body);
    return { v: 1, kind: body.kind, keyId, payload, signature: sign(null, Buffer.from(CONTEXTS[body.kind] + payload), privateKey).toString("base64url") };
  };
  return { key, keyId, seal };
}

function deviceKey(kind = "ec") {
  const { privateKey, publicKey } = kind === "ec" ? generateKeyPairSync("ec", { namedCurve: "P-256" }) : generateKeyPairSync("ed25519");
  const j = publicKey.export({ format: "jwk" });
  const jwk = kind === "ec" ? { kty: "EC", crv: "P-256", x: j.x, y: j.y } : { kty: "OKP", crv: "Ed25519", x: j.x };
  const signRaw = (data) => (kind === "ec" ? sign("sha256", Buffer.from(data), { key: privateKey, dsaEncoding: "ieee-p1363" }) : sign(null, Buffer.from(data), privateKey));
  return { jwk, jkt: jwkThumbprint(jwk), sign: (data) => b64u(signRaw(data)) };
}

const MACHINE = { machineId: "machine-0001", subscriptionId: "s1" };
const DEVICE_ID = `dev_${"A".repeat(22)}`;

async function setup({ answer = "allow", policy = null, logins = [] } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "device-trust-"));
  const clock = { t: 1_700_000_000_000 };
  const p = portal();
  const state = { served: { kind: "appmage-device-ticket-key", key: p.key, keyId: p.keyId }, asked: [], revokedAtPortal: [], list: null, events: [] };
  const trust = new DeviceTrust({
    file: path.join(dir, "trusted-devices.json"),
    machine: async () => MACHINE,
    localUser: () => "merlyne",
    fetchTicketKey: async () => state.served,
    fetchRevocations: async () => state.list,
    ask: async (req) => { state.asked.push(req); return typeof answer === "function" ? answer(req) : answer; },
    myLogins: async () => logins,
    portalRevoke: async (id) => { if (state.portalDown) throw new Error("offline"); state.revokedAtPortal.push(id); },
    emit: (event, data) => state.events.push({ event, ...data }),
    now: () => clock.t,
  });
  if (policy) await trust.setPolicy(policy);
  return { trust, p, clock, state, dir };
}

function ticketFor(env, dev, extra = {}) {
  const iat = Math.floor(env.clock.t / 1000);
  return env.p.seal({
    kind: "appmage-device-ticket", ticketId: `tkt_${b64u(randomBytes(16))}`, issuer: "https://portal.example", subscriptionId: "s1", userId: "u2", userEmail: "merlyne@example.com",
    deviceId: DEVICE_ID, deviceName: "Merlyne's Pixel", platform: "android", keyStrength: "strongbox",
    devicePublicKey: dev.jwk, deviceKeyJkt: dev.jkt, presencePublicKey: dev.presence?.jwk || null, presenceKeyJkt: dev.presence?.jkt || null,
    machineId: MACHINE.machineId, localUser: "merlyne", capabilities: ["assistant", "remote-desktop"], purpose: "", issuedAt: iat, expiresAt: iat + 120, ...extra,
  });
}

/** What MageLink does: get a challenge, sign it with the device key, present the ticket. */
async function connect(env, dev, { ticket = ticketFor(env, dev), capability = "assistant", signer = dev, onWaiting } = {}) {
  const { challengeId, challenge } = env.trust.challenge();
  const t = JSON.parse(ticket.payload);
  return env.trust.admit({ ticket, challengeId, signature: signer.sign(deviceProofMessage(t.ticketId, t.machineId, challenge)), capability, onWaiting });
}

test("first connection asks the person here; after Allow the same device key connects without asking", async () => {
  const env = await setup();
  const dev = deviceKey();
  const who = await connect(env, dev);
  assert.equal(who.deviceId, DEVICE_ID);
  assert.equal(env.state.asked.length, 1);
  assert.equal(env.state.asked[0].ownerEmail, "merlyne@example.com");
  await connect(env, dev, { capability: "remote-desktop" });
  assert.equal(env.state.asked.length, 1);
  const { devices } = await env.trust.list();
  assert.equal(devices[0].state, "trusted");
  assert.equal(devices[0].decidedBy, "person");
  assert.ok(!JSON.stringify(devices).includes(dev.jwk.x), "no key in the Settings list");
});

test("a forged or foreign-signed ticket is refused, and the pinned portal key is never replaced", async () => {
  const env = await setup();
  const dev = deviceKey();
  await connect(env, dev); // pins the key
  const good = ticketFor(env, dev);
  const edited = { ...good, payload: good.payload.replace('"merlyne"', '"root"') };
  await assert.rejects(connect(env, dev, { ticket: edited }), (e) => e.code === "TICKET_INVALID");
  // The portal (or someone on the path) starts serving another key: tickets by it are refused.
  const evil = portal();
  env.state.served = { kind: "appmage-device-ticket-key", key: evil.key, keyId: evil.keyId };
  const forged = { ...env, p: evil };
  await assert.rejects(connect(env, dev, { ticket: ticketFor(forged, dev) }), (e) => e.code === "PORTAL_KEY_CHANGED");
  await connect(env, dev); // the pinned key still works
});

test("a stolen ticket is useless without the device key; tickets and challenges work once", async () => {
  const env = await setup();
  const dev = deviceKey();
  await connect(env, dev);
  await assert.rejects(connect(env, dev, { signer: deviceKey() }), (e) => e.code === "DEVICE_PROOF_INVALID");
  const ticket = ticketFor(env, dev);
  await connect(env, dev, { ticket });
  await assert.rejects(connect(env, dev, { ticket }), (e) => e.code === "TICKET_REUSED");
  // A challenge is used up even by a failed attempt.
  const { challengeId, challenge } = env.trust.challenge();
  const t2 = ticketFor(env, dev);
  const id2 = JSON.parse(t2.payload).ticketId;
  await assert.rejects(env.trust.admit({ ticket: t2, challengeId, signature: deviceKey().sign(deviceProofMessage(id2, MACHINE.machineId, challenge)), capability: "assistant" }), (e) => e.code === "DEVICE_PROOF_INVALID");
  await assert.rejects(env.trust.admit({ ticket: t2, challengeId, signature: dev.sign(deviceProofMessage(id2, MACHINE.machineId, challenge)), capability: "assistant" }), (e) => e.code === "DEVICE_CHALLENGE_INVALID");
  // Challenges expire.
  const late = env.trust.challenge();
  env.clock.t += 61_000;
  const t3 = ticketFor(env, dev);
  await assert.rejects(env.trust.admit({ ticket: t3, challengeId: late.challengeId, signature: dev.sign(deviceProofMessage(JSON.parse(t3.payload).ticketId, MACHINE.machineId, late.challenge)), capability: "assistant" }), (e) => e.code === "DEVICE_CHALLENGE_INVALID");
});

test("tickets for another machine, account or user, an expired ticket, or a capability it lacks are refused", async () => {
  const env = await setup();
  const dev = deviceKey("ed");
  await assert.rejects(connect(env, dev, { ticket: ticketFor(env, dev, { machineId: "machine-9999" }) }), (e) => e.code === "TICKET_WRONG_MACHINE");
  await assert.rejects(connect(env, dev, { ticket: ticketFor(env, dev, { subscriptionId: "s2" }) }), (e) => e.code === "TICKET_WRONG_MACHINE");
  await assert.rejects(connect(env, dev, { ticket: ticketFor(env, dev, { localUser: "alex" }) }), (e) => e.code === "TICKET_WRONG_USER");
  await assert.rejects(connect(env, dev, { capability: "terminal" }), (e) => e.code === "TICKET_CAPABILITY");
  const old = ticketFor(env, dev);
  env.clock.t += 121_000;
  await assert.rejects(connect(env, dev, { ticket: old }), (e) => e.code === "TICKET_EXPIRED");
  // A ticket whose key thumbprint doesn't match its key.
  await assert.rejects(connect(env, dev, { ticket: ticketFor(env, dev, { deviceKeyJkt: deviceKey().jkt }) }), (e) => e.code === "TICKET_INVALID");
  assert.equal(env.state.asked.length, 0, "nothing reached the person");
});

test("a changed key for a known device, or a known key under a new device id, is refused (even with a valid ticket)", async () => {
  const env = await setup();
  const dev = deviceKey();
  await connect(env, dev);
  const swapped = deviceKey();
  await assert.rejects(connect(env, swapped), (e) => e.code === "DEVICE_KEY_CHANGED");
  await assert.rejects(connect(env, dev, { ticket: ticketFor(env, dev, { deviceId: `dev_${"B".repeat(22)}` }) }), (e) => e.code === "DEVICE_KEY_CHANGED");
  assert.equal(env.state.asked.length, 1);
  assert.ok(env.state.events.some((e) => e.event === "device-key-changed"));
});

test("Don't allow refuses and does not ask again for a minute; the my-logins policy allows only matching logins", async () => {
  const env = await setup({ answer: "deny" });
  const dev = deviceKey();
  await assert.rejects(connect(env, dev), (e) => e.code === "DEVICE_NOT_ALLOWED");
  await assert.rejects(connect(env, dev), (e) => e.code === "DEVICE_NOT_ALLOWED");
  assert.equal(env.state.asked.length, 1, "no prompt spam");
  const other = await setup({ answer: "deny", policy: "my-logins", logins: [{ email: "MERLYNE@example.com", subscriptionId: "s1", userId: "u2" }] });
  const who = await connect(other, dev);
  assert.equal(who.deviceId, DEVICE_ID);
  assert.equal(other.state.asked.length, 0);
  assert.equal((await other.trust.list()).devices[0].decidedBy, "policy");
  const wrongAccount = await setup({ answer: "deny", policy: "my-logins", logins: [{ email: "merlyne@example.com", subscriptionId: "s9", userId: "u2" }] });
  await assert.rejects(connect(wrongAccount, dev), (e) => e.code === "DEVICE_NOT_ALLOWED");
  for (const userId of ["u7", null, undefined]) {
    const otherUser = await setup({ answer: "deny", policy: "my-logins", logins: [{ email: "merlyne@example.com", subscriptionId: "s1", userId }] });
    await assert.rejects(connect(otherUser, dev), (e) => e.code === "DEVICE_NOT_ALLOWED");
    assert.equal(otherUser.state.asked.length, 1, `portal user ${userId}: the person is asked`);
  }
  await assert.rejects(other.trust.setPolicy("always"), (e) => e.code === "DEVICE_POLICY_INVALID");
});

test("a question that could not be shown refuses nothing: its own code, and the next try asks at once", async () => {
  let shown = false;
  const env = await setup({ answer: () => { if (!shown) throw Object.assign(new Error("locked"), { code: "QUESTION_NOT_SHOWN" }); return "allow"; } });
  const dev = deviceKey();
  await assert.rejects(connect(env, dev), (e) => e.code === "DEVICE_QUESTION_NOT_SHOWN");
  shown = true;
  assert.equal((await connect(env, dev)).deviceId, DEVICE_ID);
  assert.equal(env.state.asked.length, 2);
});

test("on a locked screen the device hears that it is locked, and the next try asks at once", async () => {
  let locked = true;
  const env = await setup({ answer: () => { if (locked) throw questionNotShown("SESSION_LOCKED"); return "allow"; } });
  const dev = deviceKey();
  await assert.rejects(connect(env, dev), (e) => e.code === "DEVICE_SCREEN_LOCKED" && e.message === "This computer is locked. Unlock it, then try again.");
  assert.equal((await env.trust.list()).devices.length, 0, "nothing is allowed");
  env.trust.say = async (text) => `es:${text}`;
  await assert.rejects(connect(env, dev), (e) => e.message.startsWith("es:"));
  locked = false;
  assert.equal((await connect(env, dev)).deviceId, DEVICE_ID);
  assert.equal(env.state.asked.length, 3);
});

test("the service knows the portal user a login was recorded for, and speaks the computer's language", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "device-trust-service-"));
  const services = {
    AppMageAccountService: { logins: async () => [{ attributes: { email: "merlyne@example.com", subscriptionId: "s1" } }] },
    OSConfigurationService: { getSettings: async () => ({ language: "es" }) },
  };
  const service = new DeviceTrustService({ getService: async (name) => services[name] }, { file: path.join(dir, "trusted-devices.json"), linkedLoginsDir: dir });
  await service.initialize();
  try {
    assert.equal((await service.trust.myLogins())[0].userId, null);
    await recordLinkedLogin("u2", { dir });
    assert.deepEqual(await service.trust.myLogins(), [{ email: "merlyne@example.com", subscriptionId: "s1", userId: "u2" }]);
    assert.match(await service.trust.say("This computer is locked. Unlock it, then try again."), /bloqueado/u);
  } finally {
    await service.destroy();
  }
});

test("a trust list that can't be read lets nobody in by policy: the person is asked", async () => {
  const env = await setup({ answer: "deny", policy: "my-logins", logins: [{ email: "merlyne@example.com", subscriptionId: "s1", userId: "u2" }] });
  await fs.writeFile(path.join(env.dir, "trusted-devices.json"), '{"policy":"my-logins","devices":{');
  await assert.rejects(connect(env, deviceKey()), (e) => e.code === "DEVICE_NOT_ALLOWED");
  assert.equal(env.state.asked.length, 1);
});

test("the device hears that a person is asked, with the time left, and only then", async () => {
  let answer;
  const env = await setup({ answer: () => new Promise((resolve) => { answer = resolve; }) });
  const dev = deviceKey();
  const waits = [];
  const onWaiting = (w) => waits.push(w.timeoutMs);
  const first = connect(env, dev, { onWaiting });
  while (!answer) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(waits, [60_000]);
  env.clock.t += 20_000;
  const second = connect(env, dev, { onWaiting });
  while (waits.length < 2) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(waits, [60_000, 40_000], "a second channel joins the open question");
  answer("deny");
  await assert.rejects(first, (e) => e.code === "DEVICE_NOT_ALLOWED");
  await assert.rejects(second, (e) => e.code === "DEVICE_NOT_ALLOWED");
  await assert.rejects(connect(env, dev, { onWaiting }), (e) => e.code === "DEVICE_NOT_ALLOWED");
  assert.equal(waits.length, 2, "the quiet minute after a refusal asks nobody");
  assert.equal(env.state.asked.length, 1);
});

test("device-revoked: a signed notice closes live sessions at once and the device is refused for good; forged notices do nothing", async () => {
  const env = await setup();
  const dev = deviceKey();
  await connect(env, dev);
  const closed = [];
  env.trust.attach(DEVICE_ID, { kind: "assistant-channel", close: (r) => closed.push(["channel", r]) });
  env.trust.attach(DEVICE_ID, { kind: "connector-grant", close: (r) => closed.push(["grant", r]) });
  const notice = { kind: "appmage-device-revocation", subscriptionId: "s1", deviceId: DEVICE_ID, deviceKeyJkt: dev.jkt, userId: "u2", revokedAt: Math.floor(env.clock.t / 1000), reason: "lost", seq: 1 };
  // Forged (another key) or for another account: refused, nothing closes.
  await assert.rejects(env.trust.handleRevocation({ notice: portal().seal(notice) }), (e) => e.code === "PORTAL_KEY_CHANGED");
  await assert.rejects(env.trust.handleRevocation({ notice: env.p.seal({ ...notice, subscriptionId: "s2" }) }), (e) => e.code === "TICKET_WRONG_MACHINE");
  // A ticket can't pass as a notice.
  await assert.rejects(env.trust.handleRevocation({ notice: { ...ticketFor(env, dev), kind: "appmage-device-revocation" } }), (e) => e.code === "TICKET_INVALID");
  assert.equal(closed.length, 0);
  const r = await env.trust.handleRevocation({ notice: env.p.seal(notice) });
  assert.equal(r.closed, 2);
  assert.deepEqual(closed.map((c) => c[1]), ["device-revoked", "device-revoked"]);
  await assert.rejects(connect(env, dev), (e) => e.code === "DEVICE_REVOKED");
  assert.equal((await env.trust.list()).devices[0].state, "revoked");
});

test("the signed revocation list catches up a machine that was offline; an unknown device stays refused", async () => {
  const env = await setup();
  const dev = deviceKey();
  await connect(env, dev);
  const unseen = `dev_${"C".repeat(22)}`;
  env.state.list = env.p.seal({ kind: "appmage-device-revocations", subscriptionId: "s1", machineId: MACHINE.machineId, generatedAt: 1, seq: 4, entries: [{ deviceId: DEVICE_ID, deviceKeyJkt: dev.jkt, revokedAt: 1, reason: "lost" }, { deviceId: unseen, deviceKeyJkt: "x", revokedAt: 1, reason: "removed" }] });
  assert.equal((await env.trust.syncRevocations()).applied, 2);
  await assert.rejects(connect(env, dev), (e) => e.code === "DEVICE_REVOKED");
  // A list for another machine is refused.
  env.state.list = env.p.seal({ kind: "appmage-device-revocations", subscriptionId: "s1", machineId: "machine-9", generatedAt: 1, seq: 5, entries: [] });
  await assert.rejects(env.trust.syncRevocations(), (e) => e.code === "TICKET_WRONG_MACHINE");
});

test("approvals: only the pinned presence key, for this request, once, and fresh", async () => {
  const env = await setup();
  const dev = { ...deviceKey(), presence: deviceKey() };
  await connect(env, dev);
  const approval = (signer, extra = {}) => {
    const payload = JSON.stringify({ kind: "appmage-device-approval", approvalId: b64u(randomBytes(16)), requestId: "req-1", requestDigest: "digest-1", machineId: MACHINE.machineId, deviceId: DEVICE_ID, decision: "allow", at: Math.floor(env.clock.t / 1000), ...extra });
    return { v: 1, kind: "appmage-device-approval", payload, signature: signer.sign(DEVICE_APPROVAL_CONTEXT + payload) };
  };
  const want = { deviceId: DEVICE_ID, requestId: "req-1", requestDigest: "digest-1" };
  const a = approval(dev.presence);
  assert.equal((await env.trust.verifyApproval(a, want)).decision, "allow");
  await assert.rejects(env.trust.verifyApproval(a, want), (e) => e.code === "APPROVAL_REUSED");
  // Signed by the device key (no user presence), or a forged one: refused.
  await assert.rejects(env.trust.verifyApproval(approval(dev), want), (e) => e.code === "APPROVAL_INVALID");
  await assert.rejects(env.trust.verifyApproval(approval(deviceKey()), want), (e) => e.code === "APPROVAL_INVALID");
  // For another request (an approval lifted from one action onto another), or too old.
  await assert.rejects(env.trust.verifyApproval(approval(dev.presence, { requestDigest: "digest-2" }), want), (e) => e.code === "APPROVAL_INVALID");
  await assert.rejects(env.trust.verifyApproval(approval(dev.presence, { at: Math.floor(env.clock.t / 1000) - 600 }), want), (e) => e.code === "APPROVAL_EXPIRED");
  await assert.rejects(env.trust.verifyApproval(approval(dev.presence), { ...want, deviceId: `dev_${"Z".repeat(22)}` }), (e) => e.code === "DEVICE_NOT_TRUSTED");
});

test("Settings: rename and remove; removal is refused here even when the portal can't be reached", async () => {
  const env = await setup();
  const dev = deviceKey();
  await connect(env, dev);
  const closed = [];
  env.trust.attach(DEVICE_ID, { kind: "remote-desktop", close: () => closed.push(1) });
  assert.equal((await env.trust.rename(DEVICE_ID, "Phone <script>")).name, "Phone script");
  env.state.portalDown = true;
  const r = await env.trust.revoke(DEVICE_ID);
  assert.deepEqual([r.closed, r.portal], [1, "not-reached"]);
  await assert.rejects(connect(env, dev), (e) => e.code === "DEVICE_REVOKED");
  const stat = await fs.stat(path.join(env.dir, "trusted-devices.json"));
  assert.equal(stat.mode & 0o077, 0, "the list is private to the user");
});
