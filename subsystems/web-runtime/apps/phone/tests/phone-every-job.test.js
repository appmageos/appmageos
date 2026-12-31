// Every job of the coverage plan has a check here, and what a person can press during a call asks the service for exactly that.
// Nobody is called: the service is a stand-in that notes what it was asked.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { OsPhoneApp } from "../src/client/components/OsPhoneApp.js";

const A = "11111111-1111-4111-8111-111111111111", B = "22222222-2222-4222-8222-222222222222";
const call = (callId, state, more = {}) => ({ callId, state, peerUri: "sip:1004@pbx.example.test", establishedAt: "2026-01-01T00:00:00Z", ...more });

/** What the page offers for these calls: [action, callId] of each button. */
function drawn(app) {
  const active = app.calls.find(({ callId }) => callId === app.foregroundCallId) || app.calls[0];
  return [...app._renderActive(active, app.calls).matchAll(/data-call-action="([^"]+)" data-call-id="([^"]+)"/gu)].map(([, action, id]) => [action, id]);
}

function phone(calls, foregroundCallId = calls[0]?.callId) {
  const priorDocument = globalThis.document, priorWindow = globalThis.window;
  globalThis.document = { getElementById: () => null, createElement: () => ({}), head: { appendChild() {} }, removeEventListener() {} };
  globalThis.window = undefined;
  const app = new OsPhoneApp({});
  globalThis.document = priorDocument; globalThis.window = priorWindow;
  const asked = [];
  Object.assign(app, { calls, foregroundCallId, render() {}, t: (key) => key, notify() {}, refresh: async () => {}, _loadContacts: async () => {}, rpc: async (method, args) => { asked.push([method, args]); return {}; } });
  return { app, asked };
}

/** Presses the button of the page; it has to be there. */
async function press(calls, action, callId, foreground) {
  const { app, asked } = phone(calls, foreground);
  assert.ok(drawn(app).some(([a, id]) => a === action && id === callId), `${action} is offered`);
  await app._callAction(action, callId);
  return asked;
}

test("each button of a call asks the service for exactly that", async () => {
  const ringing = [call(A, "INCOMING")], talking = [call(A, "ESTABLISHED")], held = [call(A, "HELD", { held: true })], two = [call(A, "ESTABLISHED"), call(B, "HELD", { held: true })], waiting = [call(A, "ESTABLISHED"), call(B, "INCOMING")];
  for (const [calls, action, id, asks] of [
    [ringing, "answer", A, ["VoipRpc.answer", { callId: A }]],
    [ringing, "reject", A, ["VoipRpc.reject", { callId: A }]],
    [talking, "hangup", A, ["VoipRpc.hangup", { callId: A }]],
    [talking, "hold", A, ["VoipRpc.hold", { callId: A }]],
    [held, "hold", A, ["VoipRpc.resume", { callId: A }]],
    [talking, "mute", A, ["VoipRpc.setMuted", { callId: A, muted: true }]],
    [[call(A, "ESTABLISHED", { muted: true })], "mute", A, ["VoipRpc.setMuted", { callId: A, muted: false }]],
    [two, "swap", B, ["VoipRpc.swapCalls", { foregroundCallId: A, heldCallId: B }]],
    [two, "hangup", B, ["VoipRpc.hangup", { callId: B }]],
    [waiting, "hold-answer", B, ["VoipRpc.holdAndAnswer", { activeCallId: A, incomingCallId: B }]],
    [waiting, "reject", B, ["VoipRpc.reject", { callId: B }]],
    [[call(A, "ESTABLISHED", { mediaOwner: "agent" })], "detach-agent", A, ["VoipRpc.detachAgent", { callId: A }]],
  ]) assert.deepEqual(await press(calls, action, id), [asks], action);
});

test("a call that is not connected offers no microphone button, as there is none to mute", () => {
  for (const state of ["HELD", "DIALING", "RINGING"]) assert.ok(!drawn(phone([call(A, state)]).app).some(([action]) => action === "mute"), state);
});

test("key tones, a transfer, a call and a favorite reach the service as they were given", async () => {
  const { app, asked } = phone([call(A, "ESTABLISHED")]);
  await app._sendTone(A, "#");
  await app._transfer(A, "1004");
  Object.assign(app, { number: " +12025550141 ", selectedAccountId: "acc-1" });
  await app._dial();
  const button = { dataset: { toggleStar: "c1", isStarred: "false" } };
  app._bindResults({ querySelector: () => null, querySelectorAll: (selector) => (selector === "[data-toggle-star]" ? [button] : []) });
  await button.onclick({ stopPropagation() {} });
  assert.deepEqual(asked, [["VoipRpc.sendDtmf", { callId: A, digits: "#" }], ["VoipRpc.transfer", { callId: A, target: "1004" }],
    ["VoipRpc.dial", { target: "+12025550141", accountId: "acc-1" }], ["ContactsRpc.setFavorite", { contactId: "c1", starred: true }]]);
});

test("Voicemail says how many messages each line has, and calls the number it was given", () => {
  const { app } = phone([]);
  Object.assign(app, { view: "voicemail", t: (key, values = {}) => key.replace(/\{(\w+)\}/gu, (_, name) => values[name]), voicemail: [{ accountId: "acc-1", newMessages: 2, oldMessages: 5 }],
    accounts: [{ accountId: "acc-1", label: "Work", state: "REGISTERED", voicemail: { enabled: true, target: "*97" } }, { accountId: "acc-2", label: "Home", state: "REGISTERED" }] });
  const page = app._renderView();
  assert.match(page, /New messages: 2\. Saved: 5\./u);
  assert.match(page, /has not said yet/u);
  assert.deepEqual([...page.matchAll(/data-call-target="([^"]+)"/gu)].map(([, target]) => target), ["*97"]);
});

test("every job of the plan has a host check, and every command of Phone is a job", async () => {
  const plan = JSON.parse(await readFile(new URL("./qualification.json", import.meta.url), "utf8"));
  const jobs = plan.operationInventory.jobs, ids = jobs.map(({ id }) => id).sort();
  assert.deepEqual([...new Set(plan.qualification.checks.filter(({ kind }) => kind === "host").flatMap((check) => check.jobs))].sort(), ids);
  const source = await readFile(new URL("../src/client/components/OsPhoneApp.js", import.meta.url), "utf8");
  const commands = [...source.matchAll(/= command\(\{\s*id: "([^"]+)"/gu)].map(([, id]) => id).sort();
  assert.deepEqual([...new Set(jobs.map(({ execution }) => execution.reference).filter((id) => id.startsWith("phone.")))].sort(), commands);
});
