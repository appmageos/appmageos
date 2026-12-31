import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import VoipService from "../src/server/services/VoipService.js";

class FakeIo {
  constructor() { this.handlers = new Map(); this.events = []; }
  on(name, handler) { this.handlers.set(name, handler); }
  off(name) { this.handlers.delete(name); }
  emit(name, payload) { this.events.push({ name, payload }); this.handlers.get(name)?.(payload); }
}

function fixture(accountCount = 1) {
  const accounts = Array.from({ length: accountCount }, (_, index) => ({
    id: `account-${index}`, providerId: "sip-voip", label: `Line ${index}`, username: `100${index}`,
    displayName: `Line ${index}`, services: { voip: { enabled: true } }, agentAccess: { enabled: true, services: ["voip"] }, config: { server: "pbx.example.test", transport: "TLS" }
  }));
  const credentials = new Map(accounts.map((account, index) => [account.id, { server: "pbx.example.test", username: account.username, password: `secret-${index}`, transport: "TLS", agentAccess: true }]));
  const userAccounts = {
    listAccounts: () => accounts,
    getCredentials: id => credentials.get(id),
    testConnection: async id => ({ healthy: credentials.has(id) })
  };
  const io = new FakeIo();
  const services = { UserAccountService: userAccounts, UnifiedContactsService: null, OSNotificationService: { addNotification: async value => value }, AIAgentService: null };
  const appServer = { io, getService: name => services[name] || null };
  const commands = [];
  const control = { connect: async handler => { control.handler = handler; }, disconnect() {}, invoke: async command => { commands.push(command); return command === "reginfo" ? "1000 registered 200 OK" : (command.startsWith("dialdir ") ? "call uri: sip:peer@example.test call id: native-call-1" : command.startsWith("appmage_mute ") ? `microphone ${command.endsWith(" on") ? "off" : "on"}` : "ok"); } };
  const history = [];
  const database = { init: async () => {}, close() {}, saveCall: call => history.unshift({ ...call }), history: ({ limit = 100, offset = 0 } = {}) => ({ total: history.length, calls: history.slice(offset, offset + limit) }), clear: () => { history.length = 0; } };
  // A fixed weekday afternoon (13:00 US Eastern): the Assistant's calls are checked against the
// callee's calling hours (DialPolicy), so the suite must not depend on when it runs.
  const service = new VoipService(appServer, { control, database, clock: () => new Date("2026-12-14T18:00:00Z") });
  const systemctl = [];
  service._systemctl = async action => systemctl.push(action);
  return { service, accounts, credentials, commands, systemctl, io, control };
}

test("one daemon owns any number of enabled SIP accounts and runtime files are private", async t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "appmage-voip-test-"));
  const previous = process.env.XDG_RUNTIME_DIR;
  process.env.XDG_RUNTIME_DIR = temp;
  t.after(() => { process.env.XDG_RUNTIME_DIR = previous; fs.rmSync(temp, { recursive: true, force: true }); });
  const { service, systemctl, commands, credentials } = fixture(5);
  await service.initialize();
  // SIP/baresip account adoption is deferred to onServerStart() so it never
  // sits on the session-server socket-bind path (it can take ~20s cold).
  await service.onServerStart();
  assert.deepEqual(systemctl, ["restart"], "initial adoption reloads any independently running daemon configuration");
  assert.equal(service.getServiceStatus().enabledAccountCount, 5);
  await service.reconcileAccounts();
  assert.deepEqual(systemctl, ["restart", "start"], "steady reconciliation idempotently ensures the shared daemon remains started");
  credentials.get("account-0").password = "rotated-secret";
  await service.reconcileAccounts();
  assert.ok(commands.some(command => command.startsWith("uadel sip:1000@")), "credential rotation removes only the affected runtime UA");
  assert.ok(commands.some(command => command.startsWith("uanew ") && command.includes("rotated-secret")), "credential rotation reprovisions the affected UA in place");
  assert.equal(systemctl.filter(action => action === "restart").length, 1);
  const runtime = path.join(temp, "appmage", "voip");
  assert.equal(fs.statSync(runtime).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(runtime, "accounts")).mode & 0o777, 0o600);
  assert.match(fs.readFileSync(path.join(runtime, "accounts"), "utf8"), /rotated-secret/);
  assert.doesNotMatch(JSON.stringify(service.listAccounts()), /secret-/);
  await service.destroy();
});

test("outbound caller identity is distinct from SIP authentication identity", () => {
  const { service, accounts, credentials } = fixture(1);
  credentials.get("account-0").callerIdNumber = "+12125551234";
  credentials.get("account-0").callerIdDisplayName = "Support";
  const registered = service._renderAccount(accounts[0], credentials.get("account-0"));
  const outbound = service._renderAccount(accounts[0], credentials.get("account-0"), { aorUser: "+12125551234", registrationInterval: 0, transportNeutral: true });
  assert.match(registered, /^"Support" <sip:1000@pbx\.example\.test:5061;transport=tls>/, "registered AOR must remain the provider credential identity");
  assert.match(outbound, /^"Support" <sip:\+12125551234@pbx\.example\.test:5061>/);
  assert.doesNotMatch(outbound, /transport=/, "DID alias must match inbound requests independently of provider delivery transport");
  assert.match(outbound, /;auth_user=1000;.*;regint=0;/, "outbound identity must authenticate without registering as the caller ID");
});

test("legacy TLS port and TURN settings render as working baresip configuration", () => {
  const { service, accounts, credentials } = fixture(1);
  credentials.get("account-0").port = 5060;
  credentials.get("account-0").transport = "TLS";
  credentials.get("account-0").natTraversal = "turn";
  credentials.get("account-0").turnServer = "turn.example.test:3478";
  credentials.get("account-0").turnUsername = "turn-user";
  credentials.get("account-0").turnPassword = "turn-secret";
  const rendered = service._renderAccount(accounts[0], credentials.get("account-0"));
  assert.match(rendered, /@pbx\.example\.test:5061;transport=tls>/, "legacy TLS+5060 settings must self-heal to 5061");
  assert.match(rendered, /;medianat=turn/);
  assert.match(rendered, /;stunserver="turn:turn\.example\.test:3478"/);
  assert.match(rendered, /;stunuser="turn-user"/);
  assert.match(rendered, /;stunpass="turn-secret"/);
});

test("a TCP/TLS registration refreshes often enough to keep its connection alive", () => {
  // baresip has no keepalive on a stream registration without RFC 5626 outbound support
  // from the registrar; with regint=600 the Telnyx TLS flow died silently between refreshes
  // (test laptop, 2026-12-09) and calls stuck on CALLING. Re-registration is the keepalive.
  const { service, accounts, credentials } = fixture(1);
  const regint = line => Number(line.match(/;regint=(\d+)/)?.[1]);
  assert.equal(regint(service._renderAccount(accounts[0], credentials.get("account-0"))), 120, "TLS default must refresh within the stream keepalive interval");
  accounts[0].config.registrationInterval = 3600;
  assert.equal(regint(service._renderAccount(accounts[0], credentials.get("account-0"))), 120, "a long configured TLS interval is capped");
  accounts[0].config.registrationInterval = 60;
  assert.equal(regint(service._renderAccount(accounts[0], credentials.get("account-0"))), 60, "a shorter configured interval is kept");
  credentials.get("account-0").transport = "tcp";
  accounts[0].config.registrationInterval = 600;
  assert.equal(regint(service._renderAccount(accounts[0], credentials.get("account-0"))), 120, "TCP is capped like TLS");
  credentials.get("account-0").transport = "udp";
  assert.equal(regint(service._renderAccount(accounts[0], credentials.get("account-0"))), 600, "UDP keeps its configured interval");
  credentials.get("account-0").transport = "TLS";
  const alias = service._renderAccount(accounts[0], credentials.get("account-0"), { aorUser: "+12125551234", registrationInterval: 0, transportNeutral: true });
  assert.equal(regint(alias), 0, "caller-ID aliases still never register");
});

test("auto NAT policy does not activate a merely stored STUN candidate", () => {
  const { service, accounts, credentials } = fixture(1);
  credentials.get("account-0").natTraversal = "auto";
  credentials.get("account-0").stunServer = "stun.telnyx.com:3478";
  const rendered = service._renderAccount(accounts[0], credentials.get("account-0"));
  assert.doesNotMatch(rendered, /;medianat=/);
  assert.doesNotMatch(rendered, /;stunserver=/);
});

test("DID provisioning accepts provider Request-URI users with and without an E.164 plus", async t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "appmage-voip-test-"));
  const previous = process.env.XDG_RUNTIME_DIR; process.env.XDG_RUNTIME_DIR = temp;
  t.after(() => { process.env.XDG_RUNTIME_DIR = previous; fs.rmSync(temp, { recursive: true, force: true }); });
  const { service, accounts, credentials } = fixture(1);
  credentials.get("account-0").callerIdNumber = "+13025550143";
  service.userAccounts = service.appServer.getService("UserAccountService");
  const rendered = await service._writeRuntimeConfiguration(accounts);
  assert.equal(rendered.get("account-0").lines.length, 3);
  assert.match(rendered.get("account-0").lines[1], /<sip:\+13025550143@/);
  assert.match(rendered.get("account-0").lines[2], /<sip:13025550143@/);
  assert.equal(service._findAccountId("sip:13025550143@10.13.203.184"), "account-0");
});

test("outbound caller identity requires E.164 format", () => {
  const { service, accounts, credentials } = fixture(1);
  credentials.get("account-0").callerIdNumber = "9876543210";
  assert.throws(() => service._renderAccount(accounts[0], credentials.get("account-0")), /E\.164/);
});

test("baresip events create canonical UUID calls, resolve contacts, and emit incoming notification", async t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "appmage-voip-test-"));
  const previous = process.env.XDG_RUNTIME_DIR; process.env.XDG_RUNTIME_DIR = temp;
  t.after(() => { process.env.XDG_RUNTIME_DIR = previous; fs.rmSync(temp, { recursive: true, force: true }); });
  const data = fixture(1);
  data.service.contacts = { searchContacts: async () => [{ id: "contact-1", displayName: "Alice", phones: [{ value: "+15551212", valueNormalized: "+15551212" }] }] };
  const notifications = [];
  data.service.notifications = { addNotification: async value => notifications.push(value) };
  data.service.userAccounts = (await data.service.appServer.getService("UserAccountService"));
  data.service.running = true; data.service.connected = true;
  await data.service._handleBaresipEvent({ type: "CALL_INCOMING", payload: { id: "bare-1", direction: "incoming", accountaor: "sip:1000@pbx.example.test", peeruri: "sip:+15551212@pbx.example.test" } });
  const [call] = data.service.listCalls();
  assert.match(call.callId, /^[0-9a-f-]{36}$/);
  assert.equal(call.baresipCallId, "bare-1");
  assert.equal(call.contactId, "contact-1");
  assert.equal(call.displayName, "Alice");
  assert.equal(notifications[0].actions[0].rpc, "VoipRpc.answer");
});

test("outbound agent calls preserve a canonical call id before engine events arrive", async t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "appmage-voip-test-"));
  const previous = process.env.XDG_RUNTIME_DIR; process.env.XDG_RUNTIME_DIR = temp;
  t.after(() => { process.env.XDG_RUNTIME_DIR = previous; fs.rmSync(temp, { recursive: true, force: true }); });
  const { service, commands } = fixture(1);
  service.userAccounts = await service.appServer.getService("UserAccountService"); service.running = true; service.connected = true;
  const result = await service.dial({ target: "15550000", accountId: "account-0", mediaOwner: "agent", agentId: "agent-7" });
  assert.match(result.callId, /^[0-9a-f-]{36}$/);
  assert.equal(service.getCall(result.callId).requestedAgentId, "agent-7");
  assert.equal(service.getCall(result.callId).state, "DIALING");
  assert.equal(service.getCall(result.callId).baresipCallId, "native-call-1");
  assert.equal(commands.at(-1), "dialdir sip:15550000@pbx.example.test;transport=tls audio=sendrecv video=inactive cuser=1000");
  await service._handleBaresipEvent({ type: "CALL_OUTGOING", payload: { id: "native-call-1", direction: "outgoing", peeruri: "sip:15550000@pbx.example.test;transport=tls" } });
  assert.equal(service.listCalls().length, 1, "native events must reconcile with the canonical outbound call");
});

test("migrated accounts dial through the credential-owned SIP server when metadata has no server", async () => {
  const { service, accounts, commands } = fixture(1);
  service.userAccounts = await service.appServer.getService("UserAccountService");
  delete accounts[0].config.server;
  const result = await service.dial({ target: "+919876543210", accountId: "account-0" });
  assert.equal(result.target, "sip:+919876543210@pbx.example.test");
  assert.equal(commands.at(-1), "dialdir sip:+919876543210@pbx.example.test;transport=tls audio=sendrecv video=inactive cuser=1000");

  await service.dial({ target: "sip:+919876543210;transport=tls", accountId: "account-0" });
  assert.equal(commands.at(-1), "dialdir sip:+919876543210@pbx.example.test;transport=tls audio=sendrecv video=inactive cuser=1000");
});

test("a number written with spaces, dashes or brackets is dialled as its digits", async () => {
  const { service, commands } = fixture(1);
  service.userAccounts = await service.appServer.getService("UserAccountService");
  const result = await service.dial({ target: "+1 202 555 0147", accountId: "account-0" });
  assert.equal(result.target, "sip:+12025550147@pbx.example.test");
  assert.equal(commands.at(-1), "dialdir sip:+12025550147@pbx.example.test;transport=tls audio=sendrecv video=inactive cuser=1000");
  await service.dial({ target: "(202) 555-0147", accountId: "account-0" });
  assert.equal(commands.at(-1), "dialdir sip:2025550147@pbx.example.test;transport=tls audio=sendrecv video=inactive cuser=1000");
  await service.dial({ target: "alice", accountId: "account-0" });
  assert.equal(commands.at(-1), "dialdir sip:alice@pbx.example.test;transport=tls audio=sendrecv video=inactive cuser=1000");
});

test("a call is transferred to an extension at its own server", async () => {
  const { service, commands } = fixture(1);
  service.userAccounts = await service.appServer.getService("UserAccountService");
  const { callId } = await service.dial({ target: "+12025550147", accountId: "account-0" });
  const native = service.getCall(callId).baresipCallId;
  await service.transfer(callId, "1004");
  assert.equal(commands.at(-1), `appmage_transfer ${native} sip:1004@pbx.example.test`);
  await service.transfer(callId, "sip:anna@office.example.test");
  assert.equal(commands.at(-1), `appmage_transfer ${native} sip:anna@office.example.test`);
});

test("a close event with a missing or changed native id terminates the matching active UI leg", async () => {
  const { service } = fixture(1);
  service.userAccounts = await service.appServer.getService("UserAccountService");
  const first = await service.dial({ target: "+919876543210", accountId: "account-0" });
  await service._handleBaresipEvent({
    type: "CALL_ESTABLISHED",
    payload: { id: "native-call-1", direction: "outgoing", accountaor: "sip:1000@pbx.example.test", peeruri: "sip:+919876543210@pbx.example.test;transport=tls" }
  });
  await service._handleBaresipEvent({
    type: "CALL_CLOSED",
    payload: { id: "changed-close-id", direction: "outgoing", accountaor: "sip:1000@pbx.example.test", peeruri: "sip:+919876543210@pbx.example.test;transport=tls", param: "Remote party closed" }
  });
  assert.equal(service.getCall(first.callId).state, "ENDED");
  assert.equal(service.getUiState().calls.length, 0);
});

test("dial command failures close the canonical placeholder instead of leaving a stuck call", async t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "appmage-voip-test-"));
  const previous = process.env.XDG_RUNTIME_DIR; process.env.XDG_RUNTIME_DIR = temp;
  t.after(() => { process.env.XDG_RUNTIME_DIR = previous; fs.rmSync(temp, { recursive: true, force: true }); });
  const { service, control } = fixture(1);
  service.userAccounts = service.appServer.getService("UserAccountService"); service.running = true; service.connected = true;
  control.invoke = async () => 'error processing command "dial" (Invalid argument [22])';
  await assert.rejects(() => service.dial({ target: "15550000", accountId: "account-0" }), /Invalid argument/);
  assert.equal(service.listCalls()[0].state, "FAILED");
});

test("preliminary incoming events without a native id do not duplicate the identified call", async () => {
  const { service } = fixture(1);
  service.userAccounts = service.appServer.getService("UserAccountService");
  service.accountIdentities.set("account-0", { aor: "sip:1000@pbx.example.test", username: "1000", authUsername: "1000" });
  await service._handleBaresipEvent({ type: "CALL_INCOMING", payload: { id: "", direction: "incoming", peeruri: "sip:peer@example.test" } });
  await service._handleBaresipEvent({ type: "CALL_INCOMING", payload: { id: "incoming-1", direction: "incoming", peeruri: "sip:peer@example.test" } });
  assert.equal(service.listCalls().length, 1);
  assert.equal(service.listCalls()[0].baresipCallId, "incoming-1");
});

test("message-waiting events remain account-scoped and credential-free", async t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "appmage-voip-test-"));
  const previous = process.env.XDG_RUNTIME_DIR; process.env.XDG_RUNTIME_DIR = temp;
  t.after(() => { process.env.XDG_RUNTIME_DIR = previous; fs.rmSync(temp, { recursive: true, force: true }); });
  const { service, accounts } = fixture(1);
  service.userAccounts = service.appServer.getService("UserAccountService");
  await service._writeRuntimeConfiguration(accounts);
  await service._handleBaresipEvent({ type: "MWI_NOTIFY", payload: { accountaor: "sip:1000@pbx.example.test", param: "Messages-Waiting: yes; Voice-Message: 2/3" } });
  assert.deepEqual(service.getVoicemailStatus(), [{ accountId: "account-0", waiting: true, newMessages: 2, oldMessages: 3, updatedAt: service.getVoicemailStatus()[0].updatedAt }]);
  assert.doesNotMatch(JSON.stringify(service.getVoicemailStatus()), /secret-/);
});

test("agent calls require an explicit account and account-level authorization", async t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "appmage-voip-test-"));
  const previous = process.env.XDG_RUNTIME_DIR; process.env.XDG_RUNTIME_DIR = temp;
  t.after(() => { process.env.XDG_RUNTIME_DIR = previous; fs.rmSync(temp, { recursive: true, force: true }); });
  const { service, credentials } = fixture(1);
  service.userAccounts = service.appServer.getService("UserAccountService"); service.running = true; service.connected = true;
  await assert.rejects(() => service.dial({ target: "15550000", mediaOwner: "agent", agentId: "agent-7" }), /explicit SIP account ID/);
  service.userAccounts.listAccounts()[0].agentAccess.enabled = false;
  await assert.rejects(() => service.dial({ target: "15550000", accountId: "account-0", mediaOwner: "agent", agentId: "agent-7" }), /does not allow AI agent access/);
});

test("canonical UI snapshots are sequenced and atomic call waiting operations target both legs", async () => {
  const { service, io, commands } = fixture(1);
  service.userAccounts = service.appServer.getService("UserAccountService");
  const activeId = "11111111-1111-4111-8111-111111111111";
  const incomingId = "22222222-2222-4222-8222-222222222222";
  service.calls.set(activeId, { callId: activeId, baresipCallId: "native-active", state: "ESTABLISHED", direction: "outgoing", accountId: "account-0", held: false, muted: false });
  service.calls.set(incomingId, { callId: incomingId, baresipCallId: "native-incoming", state: "INCOMING", direction: "incoming", accountId: "account-0", held: false, muted: false });
  await service.holdAndAnswer(activeId, incomingId);
  assert.ok(commands.includes("appmage_hold native-active"));
  assert.ok(commands.includes("appmage_answer native-incoming"));
  assert.equal(service.foregroundCallId, incomingId);
  const snapshots = io.events.filter(event => event.name === "voip-state-changed").map(event => event.payload);
  assert.ok(snapshots.length >= 2);
  assert.ok(snapshots.every((snapshot, index) => index === 0 || snapshot.sequence > snapshots[index - 1].sequence));
  assert.equal(snapshots.at(-1).calls.length, 2);
});

test("a call stays on hold when the engine reports on it while it is being held", async () => {
  const { service, control } = fixture(1);
  service.userAccounts = service.appServer.getService("UserAccountService");
  const callId = "11111111-1111-4111-8111-111111111111";
  const report = () => service._handleBaresipEvent({ type: "CALL_LOCAL_SDP", payload: { id: "native", direction: "outgoing", peeruri: "sip:700@pbx.example.test" } });
  service.baresipCallIds.set("native", callId);
  service.calls.set(callId, { callId, baresipCallId: "native", state: "ESTABLISHED", direction: "outgoing", accountId: "account-0", held: false, muted: false });
  control.invoke = async command => { if (/_(hold|resume) /u.test(command)) await report(); return ""; };
  await service.hold(callId);
  assert.deepEqual([service.getCall(callId).state, service.getCall(callId).held], ["HELD", true]);
  await service.resume(callId);
  assert.deepEqual([service.getCall(callId).state, service.getCall(callId).held], ["ESTABLISHED", false]);
  // The report began before the hold and ends after it.
  let found;
  service._resolveContact = () => new Promise(resolve => { found = resolve; });
  control.invoke = async () => "";
  const late = report();
  await service.hold(callId);
  found(null);
  await late;
  assert.equal(service.getCall(callId).state, "HELD");
});

test("a waiting voicemail reaches the open Phone window with the state", async () => {
  const { service, io } = fixture(1);
  service.userAccounts = service.appServer.getService("UserAccountService");
  service._findAccountId = () => "account-0";
  await service._handleBaresipEvent({ type: "MWI_NOTIFY", payload: { accountaor: "sip:1000@pbx.example.test", param: "Messages-Waiting: yes\nVoice-Message: 1/0 (0/0)" } });
  const state = io.events.filter(event => event.name === "voip-state-changed").at(-1).payload;
  assert.deepEqual(state.voicemail.map(({ accountId, newMessages }) => [accountId, newMessages]), [["account-0", 1]]);
});

test("one call read alone says the same as in the list, also that its microphone is off", async () => {
  const { service } = fixture(1);
  const callId = "11111111-1111-4111-8111-111111111111";
  service.calls.set(callId, { callId, baresipCallId: "native", state: "ESTABLISHED", accountId: "account-0", held: false, muted: false });
  await service.setMuted(callId, true);
  assert.equal(service.getCall(callId).muted, true);
  assert.deepEqual(service.getCall(callId), service.listCalls()[0]);
  await service.setMuted(callId, false);
  assert.equal(service.getCall(callId).muted, false);
  assert.equal(service.getCall("22222222-2222-4222-8222-222222222222"), null);
});

test("muting belongs to the call: another one starts with the microphone on, and going back finds the first as it was left", async () => {
  const { service, commands, control } = fixture(1);
  service.userAccounts = service.appServer.getService("UserAccountService");
  // The engine as it is: a microphone switch for each call, and a bare "mute" flips the call it has selected.
  const engine = { mics: new Map([["n1", false], ["n2", false], ["n3", false]]), selected: "n1" };
  const invoke = control.invoke;
  control.invoke = async (command) => {
    const [name, id, value] = command.split(" ");
    if (name === "appmage_mute") engine.mics.set(id, value === "on");
    if (name === "mute") engine.mics.set(engine.selected, !engine.mics.get(engine.selected));
    if (["appmage_answer", "appmage_resume"].includes(name)) engine.selected = id;
    return invoke(command);
  };
  const [first, second, third] = ["1", "2", "3"].map((digit) => `${digit.repeat(8)}-1111-4111-8111-111111111111`);
  const add = (callId, native, state) => { service.calls.set(callId, { callId, baresipCallId: native, state, direction: "incoming", peerUri: `sip:${native}@pbx.example.test`, accountId: "account-0", held: false, muted: false }); service.baresipCallIds.set(native, callId); };
  const answered = (native) => service._handleBaresipEvent({ type: "CALL_ESTABLISHED", payload: { id: native, direction: "incoming", accountaor: "sip:1000@pbx.example.test", peeruri: `sip:${native}@pbx.example.test` } });
  const truth = (callId, native, muted, when) => { assert.equal(service.getCall(callId).muted, muted, `${when}: the button`); assert.equal(engine.mics.get(native), muted, `${when}: the microphone`); };
  add(first, "n1", "ESTABLISHED");
  await service.setMuted(first, true);
  truth(first, "n1", true, "the first is muted");
  add(second, "n2", "INCOMING");
  await service.holdAndAnswer(first, second);
  await answered("n2");
  truth(second, "n2", false, "a second call taken meanwhile");
  await service.swapCalls(second, first);
  truth(first, "n1", true, "back to the first");
  await service.setMuted(first, false);
  truth(first, "n1", false, "the first is heard again");
  await service.setMuted(first, true);
  await service.endAndAnswer(first, second).catch(() => {});
  add(third, "n3", "ESTABLISHED");
  truth(third, "n3", false, "a new call");
  assert.ok(!commands.includes("mute"), "the engine's toggle is never used");
});

test("a microphone the engine did not change is not said to be off", async () => {
  const { service, control } = fixture(1);
  const callId = "11111111-1111-4111-8111-111111111111";
  service.calls.set(callId, { callId, baresipCallId: "native", state: "ESTABLISHED", accountId: "account-0", held: false, muted: false });
  for (const invoke of [async () => "command not found (appmage_mute)", async () => "", async () => { throw new Error("no bus"); }]) {
    control.invoke = invoke;
    await assert.rejects(service.setMuted(callId, true));
    assert.equal(service.getCall(callId).muted, false);
  }
});

test("a call whose transfer failed is the person's call again, and a held one is still held", async () => {
  const { service } = fixture(1);
  service.userAccounts = service.appServer.getService("UserAccountService");
  const callId = "11111111-1111-4111-8111-111111111111";
  for (const held of [false, true]) {
    service.calls.set(callId, { callId, baresipCallId: "native", state: held ? "HELD" : "ESTABLISHED", direction: "incoming", peerUri: "sip:+12025550111@pbx.example.test", accountId: "account-0", held, muted: false });
    service.baresipCallIds.set("native", callId);
    await service.transfer(callId, "799");
    assert.equal(service.getCall(callId).state, "TRANSFERRING");
    await service._handleBaresipEvent({ type: "TRANSFER_FAILED", payload: { id: "native", direction: "incoming", accountaor: "sip:1000@pbx.example.test", peeruri: "sip:+12025550111@pbx.example.test", param: "404 Not Found" } });
    assert.equal(service.getCall(callId).state, held ? "HELD" : "ESTABLISHED");
  }
});

test("an unanswered inbound call becomes missed and creates a durable callback notification", async () => {
  const { service } = fixture(1);
  service.userAccounts = service.appServer.getService("UserAccountService");
  service.accountIdentities.set("account-0", { aor: "sip:1000@pbx.example.test", username: "1000", authUsername: "1000" });
  const notifications = [];
  service.notifications = { addNotification: async value => { notifications.push(value); return value; }, dismissNotification: () => ({ success: true }) };
  await service._handleBaresipEvent({ type: "CALL_INCOMING", payload: { id: "native-missed", direction: "incoming", accountaor: "sip:1000@pbx.example.test", peeruri: "sip:+15550100@example.test" } });
  await service._handleBaresipEvent({ type: "CALL_CLOSED", payload: { id: "native-missed", direction: "incoming", accountaor: "sip:1000@pbx.example.test", peeruri: "sip:+15550100@example.test", param: "Request Timeout" } });
  const call = service.listCalls()[0];
  assert.equal(call.disposition, "missed");
  const missed = notifications.find(item => item.category === "missed-call");
  assert.deepEqual([missed.title, missed.text], ["Missed call from +15550100", "+15550100"], "the number, not the address on the line's server");
  assert.equal(missed.persistent, true);
  assert.equal(missed.actions[0].rpc, "VoipRpc.dial");
  assert.equal(missed.actions[0].params.accountId, "account-0");
});

// listAccounts() returns the registration-status cache (accountId/label/aor/state/
// voicemail only) -- it never carries `config`, so anything checking agentAccess or
// agentReceiveCalls must go through listAgentEligibleAccounts()/_accountConfig()
// instead. This was the actual bug behind "it says I have not enabled agent access
// from sip account but I did" -- the dial path was reading `config` off the wrong
// (config-less) object and always saw nothing, regardless of what was configured.
test("listAgentEligibleAccounts reuses the Online Accounts agentAccess contract", () => {
  const { service, accounts } = fixture(2);
  service.userAccounts = service.appServer.getService("UserAccountService");
  accounts[0].agentAccess = { enabled: true, services: ["voip"] };
  accounts[1].agentAccess = { enabled: false, services: ["voip"] };

  const eligible = service.listAgentEligibleAccounts();
  assert.equal(eligible.length, 1);
  assert.equal(eligible[0].id, "account-0");
  assert.ok(eligible[0].config, "must be a raw account record with config, not the status cache");

  // listAccounts() (the status cache, populated by reconcileAccounts -- untouched by
  // this lightweight fixture) never carries config at all, confirming the two are
  // genuinely different sources, not just different filters over the same one.
  service.accounts.set("account-0", { accountId: "account-0", label: "Line 0", aor: "", state: "REGISTERED", voicemail: {} });
  assert.equal(service.listAccounts()[0].config, undefined);
});

test("_accountConfig reads the live account record, not the registration-status cache", () => {
  const { service, accounts } = fixture(1);
  service.userAccounts = service.appServer.getService("UserAccountService");
  accounts[0].config.agentReceiveCalls = true;
  assert.equal(service._accountConfig("account-0").agentReceiveCalls, true);
  assert.equal(service._accountConfig("does-not-exist"), null);
});

test("an incoming call auto-answers with mediaOwner:'agent' when the account has agentReceiveCalls enabled, skipping the human ringtone/notification", async () => {
  const { service, accounts, commands } = fixture(1);
  service.userAccounts = service.appServer.getService("UserAccountService");
  service.accountIdentities.set("account-0", { aor: "sip:1000@pbx.example.test", username: "1000", authUsername: "1000" });
  accounts[0].config.agentReceiveCalls = true;
  accounts[0].config.agentIncomingInstructions = "Take a message for the on-call vet.";
  const notifications = [];
  service.notifications = { addNotification: async value => { notifications.push(value); return value; }, dismissNotification: () => ({ success: true }) };

  await service._handleBaresipEvent({ type: "CALL_INCOMING", payload: { id: "native-agent-answered", direction: "incoming", accountaor: "sip:1000@pbx.example.test", peeruri: "sip:+15550100@example.test" } });

  const call = service.listCalls()[0];
  assert.equal(call.mediaOwner, "agent");
  assert.equal(call.intent, "Take a message for the on-call vet.");
  assert.ok(commands.includes("appmage_answer native-agent-answered"), "auto-answers instead of waiting for a human to click Answer");
  assert.equal(notifications.length, 1);
  assert.match(notifications[0].title, /Agent answering/);
  assert.notEqual(notifications[0].urgency, "critical"); // the human-ring path uses "critical"; this one shouldn't
});

test("an incoming call with no agentIncomingInstructions configured still gets a sensible default intent", async () => {
  const { service, accounts } = fixture(1);
  service.userAccounts = service.appServer.getService("UserAccountService");
  service.accountIdentities.set("account-0", { aor: "sip:1000@pbx.example.test", username: "1000", authUsername: "1000" });
  accounts[0].config.agentReceiveCalls = true;
  service.notifications = { addNotification: async () => {}, dismissNotification: () => ({ success: true }) };

  await service._handleBaresipEvent({ type: "CALL_INCOMING", payload: { id: "native-default-intent", direction: "incoming", accountaor: "sip:1000@pbx.example.test", peeruri: "sip:+15550100@example.test" } });

  const call = service.listCalls()[0];
  assert.ok(call.intent && call.intent.length > 0);
});

test("an incoming call rings normally (no auto-answer) when agentReceiveCalls is not enabled", async () => {
  const { service, commands } = fixture(1);
  service.userAccounts = service.appServer.getService("UserAccountService");
  service.accountIdentities.set("account-0", { aor: "sip:1000@pbx.example.test", username: "1000", authUsername: "1000" });
  const notifications = [];
  service.notifications = { addNotification: async value => { notifications.push(value); return value; }, dismissNotification: () => ({ success: true }) };

  await service._handleBaresipEvent({ type: "CALL_INCOMING", payload: { id: "native-human-rings", direction: "incoming", accountaor: "sip:1000@pbx.example.test", peeruri: "sip:+15550100@example.test" } });

  const call = service.listCalls()[0];
  assert.notEqual(call.mediaOwner, "agent");
  assert.ok(!commands.includes("appmage_answer native-human-rings"));
  assert.equal(notifications[0].actions[0].rpc, "VoipRpc.answer");
});

test("manual agent policy exposes an authorized agent-answer action without auto-answering", async () => {
  const { service, accounts, commands } = fixture(1);
  service.userAccounts = service.appServer.getService("UserAccountService");
  service.accountIdentities.set("account-0", { aor: "sip:1000@pbx.example.test", username: "1000", authUsername: "1000" });
  accounts[0].config.agentIncomingPolicy = "manual-agent";
  const notifications = [];
  service.notifications = { addNotification: async value => notifications.push(value), dismissNotification: () => ({ success: true }) };

  await service._handleBaresipEvent({ type: "CALL_INCOMING", payload: { id: "native-manual-agent", direction: "incoming", accountaor: "sip:1000@pbx.example.test", peeruri: "sip:+15550101@example.test" } });

  assert.ok(!commands.includes("appmage_answer native-manual-agent"));
  assert.deepEqual(notifications[0].actions.map(action => action.rpc), ["VoipRpc.answer", "VoipRpc.answerWithAgent", "VoipRpc.reject"]);
});

test("disabled call waiting rejects a second incoming leg as busy", async () => {
  const { service, accounts, commands } = fixture(1);
  service.userAccounts = service.appServer.getService("UserAccountService");
  service.accountIdentities.set("account-0", { aor: "sip:1000@pbx.example.test", username: "1000", authUsername: "1000" });
  accounts[0].config.callWaiting = false;
  service.calls.set("active-call", { callId: "active-call", baresipCallId: "native-active", state: "ESTABLISHED", direction: "outgoing", accountId: "account-0" });

  await service._handleBaresipEvent({ type: "CALL_INCOMING", payload: { id: "native-busy", direction: "incoming", accountaor: "sip:1000@pbx.example.test", peeruri: "sip:+15550102@example.test" } });

  const waiting = service.listCalls().find(call => call.baresipCallId === "native-busy");
  assert.equal(waiting.disposition, "busy");
  assert.equal(waiting.state, "ENDED");
  assert.ok(commands.includes("appmage_hangup native-busy"));
  await service.destroy();
});

test("accepted local hangup ends UI state immediately without a closure timer", async () => {
  const { service, commands } = fixture(1);
  service.userAccounts = service.appServer.getService("UserAccountService");
  service.calls.set("active-call", {
    callId: "active-call", baresipCallId: "native-active", state: "ESTABLISHED",
    direction: "outgoing", accountId: "account-0", establishedAt: new Date().toISOString()
  });

  await service.hangup("active-call");

  assert.ok(commands.includes("appmage_hangup native-active"));
  assert.equal(service.calls.get("active-call").state, "ENDED");
  assert.equal(service.getUiState().calls.length, 0);
  assert.equal(service.terminationTimers.has("active-call"), false);
});

test("remote close bypasses contact lookup and clears UI on the native event", async () => {
  const { service } = fixture(1);
  service.userAccounts = service.appServer.getService("UserAccountService");
  service.calls.set("active-call", {
    callId: "active-call", baresipCallId: "native-active", state: "ESTABLISHED",
    direction: "incoming", accountId: "account-0", peerUri: "sip:+15550103@example.test"
  });
  service.baresipCallIds.set("native-active", "active-call");
  service._resolveContact = async () => { throw new Error("terminal events must not resolve contacts"); };

  await service._handleBaresipEvent({
    type: "CALL_CLOSED",
    payload: { id: "native-active", direction: "incoming", peeruri: "sip:+15550103@example.test" }
  });

  assert.equal(service.calls.get("active-call").state, "ENDED");
  assert.equal(service.getUiState().calls.length, 0);
});

test("a call is deleted only once it has ended, and what is still being written about it is dropped", async () => {
  const { service, io } = fixture();
  const outcomes = [], deleted = [], counted = [];
  service.database = { ...service.database, deleteCall: async callId => { if (callId === "unknown") return false; deleted.push(callId); return true; }, saveOutcome: async outcome => { outcomes.push(outcome.callId); }, saveUsage: async usage => { counted.push([usage.callId, usage.direction, usage.normalizedPeer, "transcript" in usage].join()); }, clear: async () => {} };
  service.calls.set("live", { callId: "live", state: "ESTABLISHED", direction: "outgoing" });
  await assert.rejects(service.deleteCall("live"), { code: "CALL_ACTIVE" });
  await assert.rejects(service.deleteCall("unknown"), { code: "TARGET_NOT_FOUND" });
  const ended = callId => ({ callId, state: "ENDED", direction: "outgoing", normalizedTarget: "+12025550147", createdAt: "2026-12-14T18:00:00Z", endedAt: "2026-12-14T18:01:00Z", transcript: [] });
  for (const callId of ["gone", "cleared", "kept"]) service.calls.set(callId, ended(callId));
  await service.deleteCall("gone");
  assert.deepEqual(deleted, ["gone"]);
  assert.ok(io.events.some(({ name, payload }) => name === "voip-state-changed" && payload.reason === "history-changed"));
  service._recordAssistantCallNow(service.calls.get("gone"));
  service.calls.delete("kept");
  await service.clearHistory();
  service._recordAssistantCallNow(service.calls.get("cleared"));
  service._recordAssistantCallNow(ended("kept"));
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(outcomes, ["kept"]);
  assert.deepEqual(counted, ["gone,outgoing,+12025550147,false", "cleared,outgoing,+12025550147,false"], "the Assistant's minutes and the call to this number still count, without what was said");
});

test("the engine lets go of a call that is ended", () => {
  const source = fs.readFileSync(new URL("../../../voip-module/appmage_voip.c", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//gu, "");
  assert.match(source, /"hangup"\)\) \{ ua_hangup\(/u);
  assert.doesNotMatch(source, /\bcall_hangup\(/u, "it keeps the call; after eight of them no call is possible (tests/live/calls.live.mjs places more)");
});
