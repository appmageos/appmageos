// What a MageLink device may do here (specs/device-permissions.md). A new device is asked about once, for
// everything; after that its settings decide. A remote desktop belongs to it, a resumed one too; a viewer that no
// device comes with is never taken for an allowed one.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { DeviceTrust } from "../src/server/devices/trust/DeviceTrust.js";
import DeviceTrustService from "../src/server/services/DeviceTrustService.js";
import RemoteSessionService from "../src/server/services/RemoteSessionService.js";
import AgentConnectionService from "../src/server/services/AgentConnectionService.js";
import { createDeviceConsentPrompter } from "../src/server/devices/trust/DeviceConsentPrompt.js";
import { questionNotShown } from "../src/server/desktop/PersonQuestion.js";
import { CONTEXTS, deviceProofMessage, jwkThumbprint } from "../src/server/devices/trust/device-proofs.js";
import { DeviceDesktops } from "../src/server/ai/remote/DeviceDesktops.js";
import { DeviceDesktopGate } from "../src/server/services/remote-session/DeviceDesktopGate.js";
import { FrameDecoder, encodeFrame } from "../src/server/ai/remote/LocalFrames.js";
import { RemoteCameraConsent } from "../src/server/helpers/os-config/RemoteCamera.js";
import { MachineChannel } from "../src/server/ai/remote/MachineChannel.js";
import { deviceProofMessage as channelProof } from "../src/server/ai/remote/DeviceChannelCrypto.js";
import { runAsAgent } from "../src/server/helpers/agent-actor.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "device-permissions-"));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, what) { for (let i = 0; i < 1000; i += 1) { const v = await check(); if (v) return v; await wait(5); } throw new Error(`timed out: ${what}`); }
const code = (c) => (e) => { assert.equal(e.code, c, e.message); return true; };
const YES = { answer: "allow", uses: { desktop: true, assistant: true }, remember: true };

const portalKeys = generateKeyPairSync("ed25519");
const portalKey = portalKeys.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
const keyId = createHash("sha256").update(Buffer.from(portalKey, "base64")).digest("hex").slice(0, 32);
function device(letter) {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const { x, y } = publicKey.export({ format: "jwk" });
  const jwk = { kty: "EC", crv: "P-256", x, y };
  return { id: `dev_${letter.repeat(22)}`, jwk, jkt: jwkThumbprint(jwk), sign: (data) => sign("sha256", Buffer.from(data), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url") };
}

function setup({ answers = [], devices = null, logins = [], administrator = null } = {}) {
  const file = path.join(tmp(), "trusted-devices.json");
  if (devices) fs.writeFileSync(file, JSON.stringify({ devices }));
  const clock = { t: 1_800_000_000_000 };
  const state = { asked: [], events: [], answers };
  const trust = new DeviceTrust({
    file, machine: async () => ({ machineId: "m1", subscriptionId: "s1" }), localUser: () => "ann", now: () => clock.t, askAgainMs: 5,
    fetchTicketKey: async () => ({ kind: "appmage-device-ticket-key", key: portalKey, keyId }), myLogins: async () => logins, unrecognisedDefault: async () => administrator,
    ask: async (about, options) => { state.asked.push(about); const next = state.answers.length ? state.answers.shift() : "deny"; return typeof next === "function" ? next(options) : next; },
    emit: (event, data) => state.events.push([event, data]),
  });
  const ticket = (dev, extra = {}) => {
    const iat = Math.floor(clock.t / 1000);
    const payload = JSON.stringify({ kind: "appmage-device-ticket", ticketId: `tkt_${randomBytes(16).toString("base64url")}`, subscriptionId: "s1", userId: "u1", userEmail: "ann@example.test",
      deviceId: dev.id, deviceName: "Phone", platform: "android", keyStrength: "strongbox", devicePublicKey: dev.jwk, deviceKeyJkt: dev.jkt, machineId: "m1", localUser: "ann",
      capabilities: ["remote-desktop"], issuedAt: iat, expiresAt: iat + 120, ...extra });
    return { v: 1, kind: "appmage-device-ticket", keyId, payload, signature: sign(null, Buffer.from(CONTEXTS["appmage-device-ticket"] + payload), portalKeys.privateKey).toString("base64url") };
  };
  const assistant = (dev) => {
    const { challengeId, challenge } = trust.challenge();
    const sealed = ticket(dev, { capabilities: ["assistant"] });
    return trust.admit({ ticket: sealed, challengeId, capability: "assistant", signature: dev.sign(deviceProofMessage(JSON.parse(sealed.payload).ticketId, "m1", challenge)) });
  };
  const desktop = (dev, extra = {}) => trust.admitDesktop({ ticket: dev && ticket(dev), ...extra });
  return { trust, state, clock, file, ticket, assistant, desktop, stored: () => JSON.parse(fs.readFileSync(file, "utf8")).devices };
}

// ── one question, for everything ──

test("a new device is asked about once: its desktop and the Assistant follow without a question", async () => {
  const w = setup({ answers: [YES] });
  const dev = device("A");
  assert.deepEqual(await w.desktop(dev), { deviceId: dev.id });
  assert.equal((await w.assistant(dev)).deviceId, dev.id);
  await w.desktop(dev);
  assert.deepEqual(w.state.asked.map((a) => [a.kind, a.uses]), [["pair", ["desktop", "assistant"]]]);
  assert.deepEqual(w.stored()[dev.id].permissions, { desktop: "allow", assistant: "allow" });
});

test("what is switched off in the question is off, whatever the device came for", async () => {
  const w = setup({ answers: [{ ...YES, uses: { desktop: false, assistant: true } }] });
  const dev = device("A");
  await assert.rejects(w.desktop(dev), code("DEVICE_DESKTOP_OFF"));
  await w.assistant(dev);
  assert.equal(w.state.asked.length, 1);
});

test("Don't allow stores nothing, and the device waits before it can ask again", async () => {
  const w = setup({ answers: ["deny", YES] });
  const dev = device("A");
  await assert.rejects(w.desktop(dev), code("DEVICE_NOT_ALLOWED"));
  assert.equal(w.stored()[dev.id], undefined);
  await assert.rejects(w.assistant(dev), code("DEVICE_NOT_ALLOWED"));
  assert.equal(w.state.asked.length, 1);
  w.clock.t += 61_000;
  await w.desktop(dev);
});

test("a question nobody could see is no answer: its own code, and the device may ask again at once", async () => {
  const w = setup({ answers: [() => { throw questionNotShown("SESSION_LOCKED"); }, () => { throw questionNotShown("no desktop"); }, YES] });
  const dev = device("A");
  await assert.rejects(w.desktop(dev), code("DEVICE_SCREEN_LOCKED"));
  await assert.rejects(w.desktop(dev), code("DEVICE_QUESTION_NOT_SHOWN"));
  await w.desktop(dev);
  assert.equal(w.state.asked.length, 3);
});

test("not remembered: allowed until the device has disconnected, and never written down", async () => {
  const w = setup({ answers: [{ ...YES, remember: false }, "deny"] });
  w.trust.awayMs = 30;
  const dev = device("A");
  await w.desktop(dev);
  const detach = await w.trust.attach(dev.id, { kind: "desktop", close() {} });
  await wait(60);
  await w.assistant(dev);
  assert.equal(w.stored()[dev.id], undefined);
  assert.equal((await w.trust.list()).devices[0].remembered, false);
  detach();
  await until(async () => !(await w.trust.list()).devices.length, "the device is forgotten");
  await assert.rejects(w.desktop(dev), code("DEVICE_NOT_ALLOWED"));
  assert.equal(w.state.asked.length, 2);
});

test("two that need the same answer share one question; when nobody waits any more it leaves the screen", async () => {
  let answer, signal;
  const w = setup({ answers: [(o) => { signal = o.signal; return new Promise((resolve) => { answer = resolve; }); }] });
  const dev = device("A");
  const gone = new AbortController();
  const first = w.desktop(dev, { signal: gone.signal });
  await until(() => answer, "the question");
  const second = w.assistant(dev);
  await until(() => w.trust.asking.get(dev.id)?.waiting === 2, "both wait");
  gone.abort();
  await assert.rejects(first, code("DEVICE_LEFT"));
  assert.equal(signal.aborted, false);
  answer(YES);
  await second;
  assert.equal(w.state.asked.length, 1);

  const v = setup({ answers: [(o) => new Promise((resolve) => o.signal.addEventListener("abort", () => resolve("deny"))), YES] });
  const left = new AbortController();
  const only = v.desktop(dev, { signal: left.signal });
  await until(() => v.state.asked.length, "the question");
  left.abort();
  await assert.rejects(only, code("DEVICE_LEFT"));
  await until(() => !v.trust.asking.size, "the question is gone");
  await v.desktop(dev); // a question taken back is no refusal
});

test("a request that comes while a taken-back question still leaves the screen gets a question of its own", async () => {
  let leave;
  const w = setup({ answers: [() => new Promise((resolve) => { leave = resolve; }), YES] });
  const dev = device("A"), gone = new AbortController();
  const first = w.desktop(dev, { signal: gone.signal });
  await until(() => leave, "the question");
  gone.abort();
  await assert.rejects(first, code("DEVICE_LEFT"));
  const second = w.desktop(dev);
  await wait(20);
  leave("deny");
  assert.deepEqual(await second, { deviceId: dev.id });
});

test("Off that comes while the Assistant's channel is opening closes it: it never becomes ready", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const deviceKey = { alg: "EdDSA", spki: publicKey.export({ format: "der", type: "spki" }).toString("base64url") }, th = Buffer.alloc(32);
  const sig = sign(null, Buffer.from(channelProof({ channelId: "c", machineId: "m1", th })), privateKey).toString("base64url");
  for (const allowed of [false, true]) {
    const closed = [], sent = [];
    const channel = Object.assign(new MachineChannel({ channelId: "c", machineId: "m1", localUser: "ann", send() {}, onClose: (reason, message, c) => closed.push(c),
      gate: { admit: async () => ({ deviceId: "d", presenceKey: null }), attach: async () => () => sent.push("detached"), allows: async (id, use) => allowed && use === "assistant" } }),
      { state: "awaiting-auth", th, hello: {}, device: { deviceKey }, sendMessage: (m) => sent.push(m.t) });
    await channel._auth({ t: "auth", sig });
    assert.deepEqual([channel.state, closed, sent], allowed ? ["ready", [], ["ready"]] : ["closed", ["DEVICE_ASSISTANT_OFF"], ["detached"]]);
  }
});

test("only the person lets their own devices in without a question", async () => {
  const service = Object.assign(Object.create(DeviceTrustService.prototype), { trust: { setPolicy: async () => ({ ok: true }) } });
  assert.throws(() => service.setPolicy("my-logins"));
  assert.throws(() => runAsAgent({ threadId: "t" }, () => service.setPolicy("my-logins", { byPerson: true })));
  assert.deepEqual(await service.setPolicy("my-logins", { byPerson: true }), { ok: true });
});

// ── settings ──

const entry = (dev, extra = {}) => ({ deviceId: dev.id, name: "Phone", ownerEmail: "ann@example.test", userId: "u1", subscriptionId: "s1", publicKey: dev.jwk, keyJkt: dev.jkt, state: "trusted", decidedBy: "person", ...extra });

test("a device allowed before the update keeps what it could do; a use added later is asked about, once", async () => {
  const old = device("A"), later = device("B");
  const w = setup({ devices: { [old.id]: entry(old), [later.id]: entry(later, { permissions: { assistant: "allow" } }) }, answers: [{ answer: "allow", remember: true }] });
  await w.desktop(old);
  await w.assistant(old);
  assert.equal(w.state.asked.length, 0);
  await w.desktop(later);
  await w.desktop(later);
  assert.deepEqual(w.state.asked, [{ kind: "use", use: "desktop", deviceName: "Phone", remember: true }]);
});

test("Ask asks at every use, with Remember off; the line that dropped isn't asked about again; Off refuses unasked", async () => {
  const dev = device("A");
  const w = setup({ devices: { [dev.id]: entry(dev) }, answers: ["allow", { answer: "allow", remember: false }] });
  await w.trust.setPermission(dev.id, "desktop", "ask");
  await w.desktop(dev);
  await w.desktop(dev, { openFor: dev.id });
  await w.desktop(dev);
  assert.deepEqual(w.state.asked.map((a) => a.remember), [false, false]);
  await w.trust.setPermission(dev.id, "desktop", "off");
  await assert.rejects(w.desktop(dev, { openFor: dev.id }), code("DEVICE_DESKTOP_OFF"));
  await assert.rejects(w.desktop(dev, { signedInBy: dev.id }), code("DEVICE_DESKTOP_OFF"));
  assert.equal(w.state.asked.length, 2);
  await w.assistant(dev);
});

test("Off ends what runs, only for that use; Forget ends everything and refuses the device", async () => {
  const dev = device("A");
  const w = setup({ devices: { [dev.id]: entry(dev) } });
  const closed = [];
  for (const kind of ["desktop", "assistant"]) await w.trust.attach(dev.id, { kind, close: (reason) => closed.push([kind, reason]) });
  await w.trust.setPermission(dev.id, "assistant", "off");
  assert.deepEqual(closed, [["assistant", "assistant-off"]]);
  await assert.rejects(w.assistant(dev), code("DEVICE_ASSISTANT_OFF"));
  await w.trust.markRevoked(dev.id, { reason: "removed", at: "2026-01-01" });
  assert.equal(closed.length, 2);
  await assert.rejects(w.desktop(dev), code("DEVICE_REVOKED"));
  await assert.rejects(w.trust.setPermission(dev.id, "desktop", "allow"), code("DEVICE_UNKNOWN"));
});

test("only a person's own click changes what a device may do", async () => {
  const dev = device("A");
  const w = setup({ devices: { [dev.id]: entry(dev) } });
  const service = Object.assign(Object.create(DeviceTrustService.prototype), { trust: w.trust });
  for (const change of [(o) => service.setPermission(dev.id, "desktop", "off", o), (o) => service.setUnrecognised("allow", o)]) {
    await assert.rejects(async () => change(), code("HUMAN_ONLY"));
    await assert.rejects(async () => runAsAgent(() => change({ byPerson: true })), code("HUMAN_ONLY"));
    await change({ byPerson: true });
  }
  for (const [use, setting] of [["files", "allow"], ["__proto__", "allow"], ["desktop", "always"]]) await assert.rejects(w.trust.setPermission(dev.id, use, setting), code("DEVICE_PERMISSION_INVALID"));
});

// ── a viewer that isn't recognised ──

test("no ticket, a bad one, a used one or another person's: not recognised, asked each time and never remembered", async () => {
  const dev = device("A");
  const w = setup({ devices: { [dev.id]: entry(dev) }, answers: Array(9).fill({ answer: "allow" }) });
  const used = w.ticket(dev);
  await w.trust.admitDesktop({ ticket: used });
  assert.equal(w.state.asked.length, 0);
  const good = w.ticket(dev);
  const bad = [null, used, { ...good, payload: good.payload.replace("ann@", "bob@") }, w.ticket(dev, { localUser: "bob" }), w.ticket(dev, { machineId: "m2" }), w.ticket(dev, { capabilities: ["assistant"] }), w.ticket(dev, { expiresAt: 1 })];
  for (const ticket of bad) assert.deepEqual(await w.trust.admitDesktop({ ticket, openFor: dev.id, signedInBy: dev.id }), { deviceId: null });
  assert.deepEqual(w.state.asked, bad.map(() => ({ kind: "unrecognised" })));
});

test("devices that can't be recognised: the person's setting, else the administrator's, else ask", async () => {
  const w = setup({ administrator: "allow" });
  assert.deepEqual(await w.desktop(null), { deviceId: null });
  await w.trust.setUnrecognised("off");
  await assert.rejects(w.desktop(null), code("DEVICE_DESKTOP_OFF"));
  assert.equal(await w.trust.desktopMayStay({ deviceId: null }), false);
  assert.equal(w.state.asked.length, 0);
  assert.equal(await setup({ administrator: "yes" }).trust.unrecognisedSetting(), "ask");
});

test("an unrecognised viewer that asks again after its question was taken back is asked about; two never share that one", async () => {
  let leave, answer;
  const w = setup({ answers: [() => new Promise((resolve) => { leave = resolve; }), () => new Promise((resolve) => { answer = resolve; })] });
  const gone = new AbortController();
  const first = w.desktop(null, { signal: gone.signal });
  await until(() => leave, "the question");
  gone.abort();
  await assert.rejects(first, code("DEVICE_LEFT"));
  const both = Promise.allSettled([w.desktop(null), w.desktop(null)]); // either may be the first to ask
  await wait(20);
  leave("deny");
  await until(() => answer, "the next question");
  await wait(20);
  answer("allow");
  const ended = await both;
  assert.deepEqual(ended.filter((e) => e.status === "fulfilled").map((e) => e.value), [{ deviceId: null }]);
  assert.deepEqual(ended.filter((e) => e.status === "rejected").map((e) => e.reason.code), ["DEVICE_QUESTION_NOT_SHOWN"]);
});

test("two viewers nobody can tell apart never share an answer", async () => {
  let answer;
  const w = setup({ answers: [() => new Promise((resolve) => { answer = resolve; })] });
  const first = w.desktop(null);
  await until(() => answer, "the question");
  await assert.rejects(w.desktop(null), code("DEVICE_QUESTION_NOT_SHOWN"));
  answer("allow");
  await first;
});

// ── the question itself ──

test("the pairing question: a switch for each use and Remember, all on; an answer without them allows nothing more", async () => {
  let props;
  const ask = (payload) => createDeviceConsentPrompter({ getService: async () => ({
    openTransientSurface: async (request) => { props = request.props; return {}; }, awaitTransientResult: async () => ({ reason: "action", action: "allow", payload }) }) });
  const about = { kind: "pair", uses: ["desktop", "assistant"], deviceName: "Phone", ownerEmail: "ann@example.test", platform: "android", keyStrength: "software" };
  const said = await ask({ switches: { desktop: true, assistant: false, remember: true } })(about);
  assert.deepEqual(said, { answer: "allow", uses: { desktop: true, assistant: false }, remember: true });
  assert.equal(props.title, "Pair this device?");
  assert.equal(props.humanOnly, true);
  assert.deepEqual(props.switches.map((s) => [s.id, s.on]), [["desktop", true], ["assistant", true], ["remember", true]]);
  assert.deepEqual(await ask({})(about), { answer: "allow", uses: { desktop: false, assistant: false }, remember: false });
  await ask({})({ kind: "unrecognised" });
  assert.equal(props.switches, undefined);
});

// ── the phone's camera ──

test("a paired device's camera starts without a question; any other viewer's is asked about each time", async (t) => {
  const w = setup({ answers: [YES] });
  const dev = device("A"); const other = device("B");
  const consent = new RemoteCameraConsent({ socketPath: path.join(tmp(), "camera", "camera.sock"), onChange: () => {}, ask: async () => { w.state.camera = (w.state.camera || 0) + 1; return "deny"; }, allowed: (id) => w.trust.desktopIsAllowed(id) });
  await consent.start();
  t.after(() => consent.stop());
  const camera = async (sessionId) => {
    consent.quietUntil = 0;
    const before = w.state.camera || 0;
    const conn = net.createConnection(consent.socketPath);
    conn.write(`${JSON.stringify({ t: "camera-request", sessionId, codec: "VP8" })}\n`);
    const answer = await new Promise((resolve, reject) => conn.once("data", (d) => resolve(JSON.parse(d).t)).once("error", reject));
    conn.destroy();
    return [answer, (w.state.camera || 0) - before];
  };
  const desktops = new DeviceDesktops({ appServer: { getService: async () => w.trust } });
  const open = async (id, ticket) => { const closing = []; const said = []; await desktops.ask({ id, ticket }, { reply: (m) => said.push(m.state), onClose: (fn) => closing.push(fn), end() {} }); assert.equal(said.at(-1), "allowed"); return () => closing.forEach((fn) => fn()); };

  const close = await open("s1", w.ticket(dev));
  assert.deepEqual(await camera("s1"), ["allow", 0], "the first time");
  assert.deepEqual(await camera("s1"), ["allow", 0], "and again");
  assert.deepEqual(await camera("s2"), ["deny", 1], "another remote session is not this device's");

  await w.trust.setPermission(dev.id, "desktop", "ask");
  assert.deepEqual(await camera("s1"), ["deny", 1], "with Ask the person is asked");
  await w.trust.setPermission(dev.id, "desktop", "allow");

  // Somebody else is on the same session: one paired viewer doesn't speak for the other.
  w.state.answers.push("allow");
  const closeOther = await open("s1", null);
  assert.deepEqual(await camera("s1"), ["deny", 1], "a viewer that isn't recognised");
  closeOther();
  assert.deepEqual(await camera("s1"), ["allow", 0]);

  close();
  assert.deepEqual(await camera("s1"), ["deny", 1], "the desktop is closed");
  await w.trust.attach(other.id, { kind: "desktop", id: "s3", close() {} });
  assert.deepEqual(await camera("s3"), ["deny", 1], "signed in with the password, but not paired");
  consent.allowed = async () => { throw new Error("no list"); };
  assert.deepEqual(await camera("s1"), ["deny", 1], "not knowing is not a yes");
});

// ── the machine agent asks the session ──

async function world(t, { w = setup(), sessions = {}, atScreen = ["ann"], times = {}, machines = {} } = {}) {
  const root = tmp();
  fs.mkdirSync(path.join(root, "1000"));
  const desktops = new DeviceDesktops({ appServer: { getService: async () => w.trust } });
  const conns = new Set();
  const serve = () => new Promise((resolve) => {
    const server = net.createServer((conn) => {
      conns.add(conn);
      conn.on("close", () => conns.delete(conn)).on("error", () => {});
      const decoder = new FrameDecoder((frame) => desktops.ask(frame, { reply: (m) => !conn.destroyed && conn.write(encodeFrame(m)), onClose: (fn) => conn.on("close", fn), end: () => conn.end() }));
      conn.on("data", (chunk) => decoder.push(chunk));
    });
    server.listen(path.join(root, "1000", "device-channel.sock"), () => resolve(server));
  });
  const state = { ended: [], shown: [], atScreen, sessions, server: await serve() };
  state.down = async () => { const { server } = state; state.server = null; const closed = new Promise((r) => server.close(r)); for (const c of conns) c.destroy(); await closed; };
  state.up = async () => { state.server = await serve(); };
  const make = () => new DeviceDesktopGate({
    endSession: async (id) => { state.ended.push(id); delete sessions[id]; }, about: async (id) => sessions[id] || null, sessionRoot: root,
    remember: async (id, desktop) => { if (sessions[id]) sessions[id].desktop = desktop; },
    accounts: async () => [{ username: "ann", uid: 1000 }, { username: "away", uid: 1001 }], showDesktop: async (id) => { state.shown.push(id); },
    machinesOf: async (uid) => { if (state.unreadable) throw new Error("no list"); return Object.keys(machines).filter((name) => machines[name] === "ann" && uid === 1000); }, administrator: async () => state.administrator || null,
    who: { uidOf: async (name) => (name === "away" ? 1001 : 1000), atScreen: async (name) => state.atScreen.includes(name), hasDesktop: async (uid) => uid === 1000 }, times: { ackMs: 500, answerMs: 2000, yesMs: 5000, signInMs: 20, againMs: [20], ...times },
  });
  const gate = make();
  t.after(async () => { gate.stop(); if (state.server) await state.down(); });
  // As the portal does it: the question first, but for a private desktop at its login screen.
  const open = async (id, payload) => { const admission = await gate.create({ sessionId: id, ...payload }); sessions[id] = { mode: payload.mode ?? "virtual", username: payload.username || null, ...(payload.vmName ? { vmName: payload.vmName } : {}), ...(payload.allowLoginScreen ? { allowLoginScreen: true } : {}) }; await gate.opened(id, admission); };
  const create = async (id, payload) => { if (payload.mode !== "virtual") await gate.ask({ sessionId: id, ...payload }); await open(id, { ...payload, requestedBy: { deviceId: payload.requestedBy?.deviceId } }); };
  const resume = async (id, requestedBy) => { if (sessions[id].username || sessions[id].vmName) await gate.ask({ sessionId: id, requestedBy }); await gate.opened(id, await gate.reconnect({ sessionId: id, requestedBy })); };
  return { w, gate, state, sessions, make, open, create, resume, by: (dev) => ({ deviceId: dev.id, ticket: w.ticket(dev) }) };
}

test("create and reconnect go only by this computer's own yes: for that session, kind and person, once, for a minute", async (t) => {
  const dev = device("A"), shadow = { mode: "shadow", username: "ann" };
  const { w, gate, open, sessions, state, by } = await world(t, { w: setup({ devices: { [dev.id]: entry(dev) } }), atScreen: ["ann", "bob"] });
  const no = (promise) => assert.rejects(promise, code("DESKTOP_NOT_ALLOWED"));
  const ask = (extra = {}) => gate.ask({ sessionId: "s1", ...shadow, requestedBy: by(dev), ...extra });
  // Nobody asked, whatever the command says about it.
  await no(open("s1", shadow));
  await no(open("s1", { ...shadow, requestedBy: by(dev), allowed: true, asked: true }));
  await no(open("s1", { mode: "input", username: "ann" }));
  // Once.
  await ask();
  await open("s1", shadow);
  delete sessions.s1;
  gate.release("s1");
  await no(open("s1", shadow));
  // Another kind, another person, another session.
  for (const [id, payload] of [["s1", { ...shadow, mode: "input" }], ["s1", { ...shadow, username: "bob" }], ["s2", shadow]]) {
    await ask();
    await no(open(id, payload));
    gate.cancel("s1");
  }
  // Too old, or taken back.
  gate.times.yesMs = 20;
  await ask();
  await until(() => !gate.yes.size, "the yes is too old");
  gate.times.yesMs = 5000;
  await no(open("s1", shadow));
  await ask();
  gate.cancel("s1");
  await no(open("s1", shadow));
  // The device was turned off between the yes and the open.
  await ask();
  await w.trust.setPermission(dev.id, "desktop", "off");
  await until(() => !gate.yes.size, "the yes is gone");
  await no(open("s1", shadow));
  await w.trust.setPermission(dev.id, "desktop", "allow");
  // Resuming: the same, by this computer's record of the session.
  sessions.s1 = { mode: "shadow", username: "ann" };
  await no(gate.reconnect({ sessionId: "s1", requestedBy: by(dev) }));
  await ask();
  sessions.s1 = { mode: "shadow", username: "bob" };
  await no(gate.reconnect({ sessionId: "s1" }));
  delete sessions.s1;
  await ask(); // a yes to open it is none to resume it
  sessions.s1 = { mode: "shadow", username: "ann" };
  await no(gate.reconnect({ sessionId: "s1" }));
  assert.equal(w.state.asked.length, 0, "nothing of it put a question on the screen");
  assert.deepEqual(state.ended, []);
});

test("the computer's own Allow for devices it can't recognise is its yes: they open and resume unasked, also through an older portal", async (t) => {
  for (const by of ["administrator", "person"]) {
    const w = setup({ administrator: by === "administrator" ? "allow" : null });
    if (by === "person") await w.trust.setUnrecognised("allow");
    const { gate, open, sessions, state } = await world(t, { w });
    await open("s1", { mode: "shadow", username: "ann" });
    await open("s2", { mode: "input", username: "ann" });
    await gate.opened("s1", await gate.reconnect({ sessionId: "s1" }));
    assert.equal(w.state.asked.length, 0);
    await w.trust.setUnrecognised("off");
    await until(() => state.ended.length === 2, "Off ends them");
    sessions.s1 = { mode: "shadow", username: "ann" };
    await assert.rejects(gate.reconnect({ sessionId: "s1" }), code("DESKTOP_OFF_FOR_DEVICE"));
  }
});

test("a refusal without a request says what helps, and is logged with its code but no person, device or ticket", async (t) => {
  const dev = device("A");
  const { gate, open, by } = await world(t);
  const lines = [];
  gate.log = { info() {}, error() {}, warn: (text, about) => lines.push({ text, ...about }) };
  await assert.rejects(open("s1", { mode: "shadow", username: "ann", requestedBy: by(dev) }), /got no request.*Try again.*needs an update/u);
  assert.deepEqual([lines.length, lines[0].step, lines[0].code, lines[0].sessionId], [1, "create", "DESKTOP_NOT_ALLOWED", "s1"]);
  assert.doesNotMatch(JSON.stringify(lines), /"ann|dev_|tkt_|signature/u);
});

test("a yes given after the question was taken back, or after a newer question, counts for nothing", async (t) => {
  const answers = [], late = () => new Promise((resolve) => { answers.push(resolve); });
  const { gate, open } = await world(t, { w: setup({ answers: [late, late] }) });
  const shadow = { mode: "shadow", username: "ann" };
  const first = assert.rejects(gate.ask({ sessionId: "s1", ...shadow }), code("SESSION_CLOSED"));
  await until(() => answers.length, "the question");
  gate.cancel("s1");
  answers[0]({ answer: "allow" });
  await first;
  await wait(30);
  await assert.rejects(open("s1", shadow), code("DESKTOP_NOT_ALLOWED"));
  // Taken back before the question even left the agent.
  const early = assert.rejects(gate.ask({ sessionId: "s1", ...shadow }), code("SESSION_CLOSED"));
  gate.cancel("s1");
  await early;
  assert.equal(gate.yes.size, 0);
  assert.equal(answers.length, 1);
});

test("taking the question back takes it off the screen and closes no session", async (t) => {
  let signal;
  const { gate, state } = await world(t, { w: setup({ answers: [(o) => { signal = o.signal; return new Promise(() => {}); }] }) });
  const asked = gate.ask({ sessionId: "s1", mode: "shadow", username: "ann" });
  const refused = assert.rejects(asked, code("SESSION_CLOSED"));
  await until(() => signal, "the question");
  gate.cancel("s1");
  await refused;
  await until(() => signal.aborted, "the question is taken back");
  assert.deepEqual(state.ended, []);
});

test("a resumed shared desktop is checked again: Off, a forgotten device and an unknown viewer don't get it back", async (t) => {
  const dev = device("A");
  const { w, create, resume, sessions, by, state } = await world(t, { w: setup({ devices: { [dev.id]: entry(dev) } }) });
  await create("s1", { mode: "shadow", username: "ann", requestedBy: by(dev) });
  await resume("s1", by(dev));
  assert.equal(w.state.asked.length, 0);
  await assert.rejects(resume("s1", undefined), code("DESKTOP_NOT_ALLOWED"));
  assert.ok(sessions.s1, "a refused resume ends nothing");
  await w.trust.setPermission(dev.id, "desktop", "off");
  await until(() => state.ended.includes("s1"), "Off ends it");
  sessions.s1 = { mode: "shadow", username: "ann" };
  await assert.rejects(resume("s1", by(dev)), code("DESKTOP_OFF_FOR_DEVICE"));
  await w.trust.markRevoked(dev.id, { reason: "removed", at: "2026-01-01" });
  await assert.rejects(resume("s1", by(dev)), code("DEVICE_REVOKED"));
});

test("creating a session that is there already follows its own record, not what the command says it is", async (t) => {
  const { gate, sessions } = await world(t);
  sessions.s1 = { mode: "shadow", username: "ann" };
  await assert.rejects(gate.create({ sessionId: "s1", mode: "virtual" }), code("DESKTOP_NOT_ALLOWED"));
});

test("a private desktop: its password is the question; the device that typed it may resume it, another one is asked about", async (t) => {
  const mine = device("A"), other = device("B");
  const { w, gate, create, resume, sessions, state, by } = await world(t);
  await create("p1", { mode: "virtual", requestedBy: { deviceId: mine.id } });
  await resume("p1", { deviceId: mine.id }); // still at its login screen
  sessions.p1.username = "ann";
  await gate.notice([{ sessionId: "p1" }]);
  await until(() => gate.open.get("p1")?.conn, "the session knows of it");
  await resume("p1", by(mine));
  assert.equal(w.state.asked.length, 0);
  await assert.rejects(resume("p1", by(other)), code("DESKTOP_NOT_ALLOWED"));
  await assert.rejects(resume("p1", { deviceId: mine.id }), code("DESKTOP_NOT_ALLOWED")); // only named, not proved
  assert.deepEqual(w.state.asked.map((a) => a.kind), ["pair", "unrecognised"]);
  assert.deepEqual(state.ended, []);
});

test("the shared login screen opens; when its person signs in, their session decides", async (t) => {
  const dev = device("A");
  const { w, create, state, by } = await world(t, { atScreen: [], w: setup({ answers: ["deny"] }) });
  await assert.rejects(create("s0", { mode: "shadow", username: "ann" }), code("NOT_AT_SCREEN"));
  await create("s1", { mode: "shadow", username: "ann", allowLoginScreen: true, requestedBy: by(dev) });
  await wait(60);
  assert.equal(w.state.asked.length, 0);
  state.atScreen.push("ann");
  await until(() => state.ended.includes("s1"), "Don't allow ends it");
  assert.equal(w.state.asked[0].kind, "pair");
  assert.deepEqual(state.shown, [], "their desktop was never shown");
});

test("the sign-in question at the shared login screen keeps its time: the heartbeat doesn't end it, and the desktop is shown only after the yes", async (t) => {
  let answer;
  const dev = device("A");
  const { gate, create, state, sessions, by } = await world(t, { atScreen: [], w: setup({ answers: [() => new Promise((resolve) => { answer = resolve; })] }) });
  await create("s1", { mode: "shadow", username: "ann", allowLoginScreen: true, requestedBy: by(dev) });
  assert.equal(sessions.s1.desktop.watch, true);
  state.atScreen.push("ann");
  await until(() => answer, "the question");
  for (let i = 0; i < 5; i += 1) { await gate.notice([{ sessionId: "s1" }]); await wait(20); }
  assert.deepEqual([state.ended, state.shown], [[], []]);
  answer(YES);
  await until(() => state.shown.includes("s1"), "the desktop is shown");
  assert.deepEqual(state.ended, []);
  assert.deepEqual(sessions.s1.desktop, { deviceId: dev.id, signedInBy: null });
});

const notYet = () => { throw questionNotShown("TRANSIENT_HOST_UNAVAILABLE"); };
const atLogin = (by) => ({ mode: "shadow", username: "ann", allowLoginScreen: true, ...(by ? { requestedBy: by } : {}) });

test("a desktop that is just starting can't show the sign-in question yet: it is asked again as the same device, and nothing is shown before the yes", async (t) => {
  let answer;
  const dev = device("A");
  // Each try takes longer than half of the time for an answer: the time starts with each question.
  const slow = async () => { await wait(120); notYet(); };
  const { w, create, state, sessions, by } = await world(t, { atScreen: [], times: { answerMs: 200 }, w: setup({ answers: [slow, slow, slow, () => new Promise((resolve) => { answer = resolve; })] }) });
  await create("s1", atLogin(by(dev)));
  state.atScreen.push("ann");
  await until(() => answer, "the question is there at last");
  assert.deepEqual(w.state.asked.map((q) => q.kind), ["pair", "pair", "pair", "pair"]);
  assert.deepEqual([state.ended, state.shown], [[], []]);
  answer(YES);
  await until(() => state.shown.includes("s1"), "the desktop is shown");
  assert.deepEqual([state.ended, sessions.s1.desktop.deviceId], [[], dev.id]);
});

test("a viewer that resumes while somebody signs in waits for the new desktop too, with one question; other resumes don't", async (t) => {
  let answer;
  const dev = device("A"), other = device("B");
  const { w, create, resume, state, sessions, by } = await world(t, { atScreen: [], w: setup({ answers: [notYet, notYet, notYet, () => new Promise((resolve) => { answer = resolve; })] }) });
  await create("s1", atLogin(by(dev)));
  state.atScreen.push("ann");
  const resumed = resume("s1", by(dev));
  resumed.catch(() => {});
  await until(() => answer, "the question is there at last");
  await wait(60);
  assert.deepEqual([w.state.asked.length, state.ended, state.shown], [4, [], []]);
  answer(YES);
  await resumed;
  assert.deepEqual([w.state.asked.length, state.ended, sessions.s1.desktop.deviceId], [4, [], dev.id]);

  w.state.answers.push(notYet, YES);
  await assert.rejects(resume("s1", by(other)), code("DESKTOP_QUESTION_NOT_SHOWN"));
  assert.equal(w.state.asked.length, 5);
});

test("a viewer that waits while the sign-in is refused hears that refusal, not that somebody else has the desktop", async (t) => {
  for (const [last, why] of [["deny", "DESKTOP_NOT_ALLOWED"], [() => { throw questionNotShown("SESSION_LOCKED"); }, "DEVICE_SCREEN_LOCKED"]]) {
    let answer;
    const dev = device("A");
    const { create, resume, state, by } = await world(t, { atScreen: [], w: setup({ answers: [() => new Promise((resolve, reject) => { answer = () => { try { resolve(typeof last === "function" ? last() : last); } catch (error) { reject(error); } }; })] }) });
    await create("s1", atLogin(by(dev)));
    state.atScreen.push("ann");
    await until(() => answer, "the question is there");
    const refused = assert.rejects(resume("s1", by(dev)), code(why));
    await wait(40);
    answer();
    await refused;
    await until(() => state.ended.includes("s1"), "it ends");
  }
});

test("a viewer that isn't recognised is asked about again too, also after the machine agent started again", async (t) => {
  const { w, gate, make, create, state } = await world(t, { atScreen: [], w: setup({ answers: [notYet, "allow"] }) });
  await create("s1", atLogin());
  gate.stop();
  state.atScreen.push("ann");
  const next = make();
  t.after(() => next.stop());
  await next.notice([{ sessionId: "s1" }]);
  await until(() => state.shown.includes("s1"), "the desktop is shown");
  assert.deepEqual([w.state.asked.length, state.ended], [2, []]);
});

test("at the sign-in every answer is final: Don't allow, none in time, a locked screen; and the tries end after 30 seconds", async (t) => {
  const locked = () => { throw questionNotShown("SESSION_LOCKED"); };
  for (const [last, asked] of [["deny", 2], [locked, 2]]) {
    const dev = device("A");
    const { w, create, state, by } = await world(t, { atScreen: [], w: setup({ answers: [notYet, last, YES] }) });
    await create("s1", atLogin(by(dev)));
    state.atScreen.push("ann");
    await until(() => state.ended.includes("s1"), "it ends");
    await wait(60);
    assert.deepEqual([w.state.asked.length, state.shown], [asked, []]);
  }
  const dev = device("A"), w = setup();
  w.state.answers = Array.from({ length: 9 }, () => () => { w.clock.t += 10_000; notYet(); });
  const { create, state, by } = await world(t, { atScreen: [], w });
  await create("s1", atLogin(by(dev)));
  state.atScreen.push("ann");
  await until(() => state.ended.includes("s1"), "it ends");
  assert.deepEqual([w.state.asked.length, state.shown], [3, []]);
});

test("a remote desktop closed while the sign-in question can't be shown is not asked about any more; other questions are never repeated", async (t) => {
  const dev = device("A"), w = setup({ answers: Array(200).fill(notYet) });
  const { gate, create, state, by } = await world(t, { atScreen: [], w });
  await create("s1", atLogin(by(dev)));
  state.atScreen.push("ann");
  await until(() => w.state.asked.length > 2, "tries");
  gate.release("s1");
  await wait(40);
  const { length } = w.state.asked;
  await wait(60);
  assert.equal(w.state.asked.length, length);

  await assert.rejects(w.desktop(dev), code("DEVICE_QUESTION_NOT_SHOWN"));
  assert.equal(w.state.asked.length, length + 1);
});

test("a second device that resumes at the login screen needs its own yes; one that resumes the desktop has it", async (t) => {
  const a = device("A"), b = device("B");
  const { create, resume, state, by } = await world(t, { atScreen: [], w: setup({ devices: { [a.id]: entry(a) }, answers: ["deny"] }) });
  await create("s1", { mode: "shadow", username: "ann", allowLoginScreen: true, requestedBy: by(a) });
  state.atScreen.push("ann");
  await until(() => state.shown.length === 1, "A has its yes");
  await resume("s1", by(a));
  state.atScreen.pop();
  await resume("s1", by(b));
  state.atScreen.push("ann");
  await until(() => state.ended.includes("s1"), "Don't allow for B ends it");
  assert.equal(state.shown.length, 1);
});

test("a resume tells Root1 of the yes only when the gate gave one, whatever the command says", async () => {
  const calls = [];
  const root = { reconnect: async (request) => { calls.push(request); return { ok: true, state: "media-rejoined", mode: "shadow" }; } };
  const remote = new RemoteSessionService({ getService: async () => null }, { uid: 1000, registryDir: tmp(), rootClient: root });
  const agent = new AgentConnectionService({ getService: async (name) => (name === "RemoteSessionService" ? remote : null) }, {});
  const gate = await agent._desktops();
  gate.opened = async () => {};
  for (const [admission, allowed] of [[{ loginScreen: true, watch: true }, false], [{ loginScreen: true }, true], [{ loginScreen: false }, false]]) {
    gate.reconnect = async () => admission;
    await agent._executeCommand("reconnect-remote-session", { sessionId: "s1", rejoin: true, desktopAllowed: true });
    assert.deepEqual(calls.pop(), { sessionId: "s1", rejoin: true, ...(allowed ? { desktopAllowed: true } : {}) });
  }
  gate.stop();
});

test("a machine agent that starts again over a shared login screen still asks the person who signed in", async (t) => {
  const { w, gate, make, create, state } = await world(t, { atScreen: [], w: setup({ answers: ["deny"] }) });
  await create("s1", { mode: "shadow", username: "ann", allowLoginScreen: true });
  gate.stop();
  state.atScreen.push("ann");
  const next = make();
  t.after(() => next.stop());
  await next.notice([{ sessionId: "s1" }]);
  await until(() => state.ended.includes("s1"), "Don't allow ends it");
  assert.deepEqual(w.state.asked, [{ kind: "unrecognised" }]);
  assert.deepEqual(state.shown, []);
});

test("a desktop that can't be followed doesn't stay open", async (t) => {
  const dev = device("A");
  const { gate, create, state, by } = await world(t, { w: setup({ devices: { [dev.id]: entry(dev) } }) });
  gate.remember = async () => { throw new Error("disk full"); };
  await assert.rejects(create("s1", { mode: "shadow", username: "ann", requestedBy: by(dev) }), /disk full/u);
  assert.deepEqual(state.ended, ["s1"]);
});

test("no session server: refused as not answering; one that restarts under an open desktop still reaches it", async (t) => {
  const dev = device("A");
  const { w, gate, create, state, by } = await world(t, { w: setup({ devices: { [dev.id]: entry(dev) } }) });
  await create("s1", { mode: "shadow", username: "ann", requestedBy: by(dev) });
  await state.down();
  await assert.rejects(create("s2", { mode: "shadow", username: "ann", requestedBy: by(dev) }), code("SESSION_NOT_ANSWERING"));
  await wait(50);
  assert.deepEqual(state.ended, []);
  await state.up();
  await until(() => gate.open.get("s1")?.conn, "connected again");
  await w.trust.setPermission(dev.id, "desktop", "off");
  await until(() => state.ended.includes("s1"), "Off ends it");
});

test("after a restart of the machine agent the open desktops are found again", async (t) => {
  const dev = device("A");
  const { w, gate, make, create, state, by } = await world(t, { w: setup({ devices: { [dev.id]: entry(dev) } }) });
  await create("s1", { mode: "shadow", username: "ann", requestedBy: by(dev) });
  gate.stop();
  const next = make();
  t.after(() => next.stop());
  await next.notice([{ sessionId: "s1" }]);
  await until(() => next.open.get("s1")?.conn, "connected again");
  await w.trust.markRevoked(dev.id, { reason: "removed", at: "2026-01-01" });
  await until(() => state.ended.includes("s1"), "forgetting the device ends it");
});

test("unrecognised viewers set to Off: the open one ends", async (t) => {
  const { w, create, state } = await world(t, { w: setup({ administrator: "allow" }) });
  await create("s1", { mode: "shadow", username: "ann" });
  await w.trust.setUnrecognised("off");
  await until(() => state.ended.includes("s1"), "it ends");
});

// ── virtual machines ──

test("a virtual machine's screen, start and stop follow the same pairing: asked once, Off closes and refuses them", async (t) => {
  const dev = device("A"), box = { mode: "vm", vmName: "box", ownerUser: "ann" };
  const { w, gate, open, create, resume, state, by } = await world(t, { w: setup({ answers: [YES] }), machines: { box: "ann" }, atScreen: [] });
  await assert.rejects(open("v1", box), code("DESKTOP_NOT_ALLOWED"));
  await assert.rejects(open("v1", { mode: "vm" }), code("SESSION_NOT_ANSWERING")); // a machine nobody has
  assert.equal(w.state.asked.length, 0);
  await gate.job({ name: "box", ownerUser: "ann", requestedBy: by(dev) });
  await create("v1", { ...box, requestedBy: by(dev) });
  await resume("v1", by(dev));
  await gate.job({ name: "box", requestedBy: by(dev) });
  assert.deepEqual(w.state.asked.map((a) => a.kind), ["pair"]);
  await w.trust.setPermission(dev.id, "desktop", "off");
  await until(() => state.ended.includes("v1"), "Off closes its screen");
  await assert.rejects(gate.job({ name: "box", ownerUser: "ann", requestedBy: by(dev) }), code("DESKTOP_OFF_FOR_DEVICE"));
  await assert.rejects(gate.ask({ sessionId: "v2", ...box, requestedBy: by(dev) }), code("DESKTOP_OFF_FOR_DEVICE"));
});

test("a yes for one virtual machine opens no other, and a device that isn't recognised is asked about by the machine's name", async (t) => {
  const { w, gate, open } = await world(t, { w: setup({ answers: [{ answer: "allow" }, "deny"] }), machines: { box: "ann", other: "ann" } });
  await gate.ask({ sessionId: "v1", mode: "vm", vmName: "box" });
  await assert.rejects(open("v1", { mode: "vm", vmName: "other" }), code("DESKTOP_NOT_ALLOWED"));
  await assert.rejects(gate.job({ name: "other" }), code("DESKTOP_NOT_ALLOWED"));
  assert.deepEqual(w.state.asked, [{ kind: "unrecognised", machine: "box" }, { kind: "unrecognised", machine: "other" }]);
});

test("whose virtual machine it is comes from this computer; without its owner here only the administrator's Allow lets anything in", async (t) => {
  const { w, gate, open, state } = await world(t, { machines: { box: "ann", far: "away" } });
  await assert.rejects(gate.job({ name: "box", ownerUser: "bob" }), code("DESKTOP_NOT_ALLOWED"));
  for (const job of [{ name: "far", ownerUser: "away" }, { name: "unknown" }]) await assert.rejects(gate.job(job), code("SESSION_NOT_ANSWERING"));
  state.administrator = "off";
  await assert.rejects(gate.job({ name: "far" }), code("SESSION_NOT_ANSWERING"));
  state.administrator = "allow";
  await gate.job({ name: "far" });
  await open("v1", { mode: "vm", vmName: "far" });
  assert.equal(w.state.asked.length, 0);
  await assert.rejects(gate.job({ name: "box" }), code("DESKTOP_NOT_ALLOWED"), "its owner is here: the owner is asked");
  await assert.rejects(gate.job({ name: "box", ownerUser: "away" }, { creates: "away" }), code("DESKTOP_NOT_ALLOWED"), "that name is somebody else's");
  assert.deepEqual(await gate.job({ name: "fresh" }, { creates: "away" }), { owner: "away", trialGuest: false });
});

test("the administrator's Allow never stands in for an owner who is here: not with a wrong name, an unreadable list or a server that starts again", async (t) => {
  const { w, gate, open, state } = await world(t, { machines: { box: "ann" } });
  state.administrator = "allow";
  await w.trust.setUnrecognised("off");
  const screen = (ownerUser) => open("v1", { mode: "vm", vmName: "box", ownerUser });
  for (const named of ["away", "bob"]) {
    await assert.rejects(gate.job({ name: "box", ownerUser: named }), code("DESKTOP_NOT_ALLOWED"));
    await assert.rejects(screen(named), code("DESKTOP_NOT_ALLOWED"));
  }
  for (const named of ["ann", null, undefined]) await assert.rejects(gate.job({ name: "box", ownerUser: named }), code("DESKTOP_OFF_FOR_DEVICE"));
  state.unreadable = true;
  for (const named of ["ann", "away", null]) {
    await assert.rejects(gate.job({ name: "box", ownerUser: named }), code("SESSION_NOT_ANSWERING"));
    await assert.rejects(screen(named), code("SESSION_NOT_ANSWERING"));
  }
  state.unreadable = false;
  await state.down();
  await assert.rejects(gate.job({ name: "box" }), code("SESSION_NOT_ANSWERING"));
});

// ── the portal's commands ──

test("a job runs in the account of the person it was decided for, whatever else it names", async () => {
  const ran = [];
  const jobs = { accountOf: async () => "ann", executeJob: async (job) => { ran.push(job); return { ok: true }; } };
  const agent = new AgentConnectionService({ getService: async (name) => ({ RemoteSessionService: {}, CommandExecutionService: jobs })[name] || null }, {});
  const gate = await agent._desktops();
  let owner = "ann";
  gate._ownerOf = async () => owner;
  gate._admitMachine = async () => ({ conn: null });
  const job = (step, payload) => agent._executeCommand("execute-job", { jobId: "j", operation: `machines.instance.${step}`, payload });
  await job("destroy", { name: "box", username: "bob" });
  await job("start", { name: "box", username: "bob", ownerUser: null });
  owner = null;
  await job("create", { name: "new", username: "ann", source: { alias: "x" } });
  await job("stop", { name: "far", username: "bob", ownerUser: "away" }); // its owner isn't here; the administrator allows it
  assert.deepEqual(ran.map((r) => r.payload), [{ name: "box", ownerUser: "ann" }, { name: "box", ownerUser: "ann" }, { name: "new", source: { alias: "x" }, ownerUser: "ann" }, { name: "far" }]); // not "away": there "far" could be an id
  gate.stop();
});

test("a job can't open a screen or touch a virtual machine around the question", async () => {
  const ran = [], asked = [];
  const remote = { requestSession: async () => { ran.push("screen"); return { ok: true }; }, about: async () => null, remember: async () => {}, closeSession: async () => {} };
  const jobs = { accountOf: async () => "ann", executeJob: async ({ operation }) => { ran.push(operation); return { ok: true }; } };
  const agent = new AgentConnectionService({ getService: async (name) => ({ RemoteSessionService: remote, CommandExecutionService: jobs })[name] || null }, {});
  const gate = await agent._desktops();
  gate.who = { uidOf: async () => 1000, atScreen: async () => true };
  gate._ownerOf = async () => "ann";
  gate._admitMachine = async (id, name, { requestedBy }, { owner }) => { asked.push([name, owner, requestedBy]); throw Object.assign(new Error("no"), { code: "DESKTOP_NOT_ALLOWED" }); };
  gate._talk = async () => { throw Object.assign(new Error("no"), { code: "DESKTOP_NOT_ALLOWED" }); };
  const job = (operation, payload, more = {}) => agent._executeCommand("execute-job", { jobId: "j", operation, payload, ...more });
  await assert.rejects(job("stream.start", { sessionId: "s1", mode: "shadow", username: "ann" }), code("DESKTOP_NOT_ALLOWED"));
  await assert.rejects(job("stream.start", { sessionId: "s1", mode: "vm", vmName: "box" }), code("DESKTOP_NOT_ALLOWED"));
  asked.length = 0;
  const steps = ["create", "start", "stop", "restart", "config", "destroy"];
  for (const step of steps) await assert.rejects(job(`machines.instance.${step}`, { name: "box", ownerUser: "ann" }, { requestedBy: { deviceId: "d" } }), code("DESKTOP_NOT_ALLOWED"));
  assert.deepEqual(asked, steps.map(() => ["box", "ann", { deviceId: "d" }]));
  assert.deepEqual(ran, []);
  await job("machines.instance.list", {});
  gate._admitMachine = async () => ({ conn: null });
  await job("machines.instance.start", { name: "box" });
  assert.deepEqual(ran, ["machines.instance.list", "machines.instance.start"]);
  gate.stop();
});

test("create and reconnect open nothing without the session's yes, and a close releases it", async () => {
  const calls = [];
  const remote = { requestSession: async (p) => { calls.push(["create", p.sessionId]); return { ok: true }; }, reconnectSession: async (p) => { calls.push(["reconnect", p.sessionId]); return { ok: true }; },
    closeSession: async (id) => { calls.push(["close", id]); return { ok: true }; }, listActive: () => [], about: async () => ({ mode: "shadow", username: "ann" }), remember: async () => {} };
  const agent = new AgentConnectionService({ getService: async (name) => (name === "RemoteSessionService" ? remote : null) }, {});
  const real = agent._desktops.bind(agent);
  const gate = await real();
  let allowed = false;
  gate.who = { uidOf: async () => 1000, atScreen: async () => true };
  gate._talk = async () => { if (!allowed) throw Object.assign(new Error("no"), { code: "DESKTOP_NOT_ALLOWED" }); return { conn: null, deviceId: null }; };
  const command = (type, payload) => agent._executeCommand(type, payload);
  for (const type of ["create-remote-session", "reconnect-remote-session"]) await assert.rejects(command(type, { sessionId: "s1", mode: "shadow", username: "ann" }), code("DESKTOP_NOT_ALLOWED"));
  assert.deepEqual(calls, []);
  allowed = true;
  await command("ask-remote-session", { sessionId: "s1", mode: "shadow", username: "ann" });
  await command("reconnect-remote-session", { sessionId: "s1" });
  assert.ok(gate.open.has("s1"));
  await command("cancel-ask-remote-session", { sessionId: "s1" });
  assert.deepEqual(calls, [["reconnect", "s1"]]);
  await command("close-remote-session", { sessionId: "s1" });
  assert.equal(gate.open.has("s1"), false);
  gate.stop();
});
