// Phone, the jobs of a real call: call, end, hold, mute, keys, transfer, answer, decline, two calls at once, and what
// needs an account (choosing the line, voicemail). Each job is also done the Assistant's way, has a failure case and is
// checked at the phone service and at the exchange. The exchange is our own (sip-server.mjs), in a container whose network
// has no way out; its accounts are the only ones here, so no person can be called whatever goes wrong. With another phone
// account or a call on this machine nothing is tried. What is heard is not judged, only that the calls are as they should be.
// Run: just test-app-script <instance> <uid> phone/tests/live/calls.live.mjs
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { LiveApp } from "./live-app.mjs";
import { NUMBERS, startSipServer } from "./sip-server.mjs";

const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Phone", name: "Phone" });
const run = Date.now().toString(36).slice(-6);
const ONE = `anna${run}`, TWO = `bert${run}`;
const attr = JSON.stringify;
const FIELD = ".phone-number";
const click = (selector) => ({ action: "click", selector });
const type = (selector, value) => ({ action: "type", selector, value });
const wait = (selector, state = "visible") => ({ action: "wait", selector, state, timeout: 15_000 });
const view = (name) => `.phone-nav [data-view="${name}"]`;
const show = (name) => app.person([click(view(name)), wait(`${view(name)}.active`)]);
const button = (action, id) => `.phone-active [data-call-action="${action}"][data-call-id=${attr(id)}]`;
const eventually = (probe, what) => app.until(probe, what, 20_000);
const voip = (method, params = {}) => app.rpc(`VoipRpc.${method}`, params);
const live = async () => (await voip("listCalls")).filter((call) => !["ENDED", "FAILED"].includes(call.state));
const of = (id) => voip("getCall", { callId: id });
const is = (id, state) => eventually(async () => (await of(id)).state === state, `The call is not ${state}`);

let server, one, two;
const atExchange = async (name = ONE) => (await server.calls()).filter((call) => call.account === name);
/** Every call is over, here and at the exchange. */
const quiet = async () => {
  for (const call of await live()) await voip("hangup", { callId: call.callId });
  await eventually(async () => !(await live()).length && !(await server.calls()).length, "A call is still open");
};
const idOf = async (number) => eventually(async () => (await live()).find((call) => call.peerUri.includes(number))?.callId, `There is no call with ${number}`);
/** The Assistant's own way to a call that a case needs. */
const callUp = async (number, state = "ESTABLISHED") => { const { callId } = await voip("dial", { target: number, accountId: one }); await is(callId, state); return callId; };
/** Somebody calls the first account; the call is ringing here. */
const calledBy = async (digits, name = ONE) => { await server.ring(name, digits); const id = await idOf(`1202555${digits}`); await is(id, "INCOMING"); return id; };
const direction = (number, wanted) => eventually(async () => wanted.includes(await server.direction(number)), `The other side was not told: ${wanted.join(" or ")}`);
const HELD = ["sendonly", "inactive"], TALKING = ["sendrecv"];

const before = new Set((await voip("getHistory", { limit: 500 })).calls.map((call) => call.callId));
const defaults = await app.rpc("AccountRpc.getDefaults");
if ((await voip("listAccounts")).length) app.stopped = "There is a phone account on this machine: this script never runs beside one that can call people";
else if ((await live()).length) app.stopped = "There is a call on this machine";
else {
  app.cleanup(async () => {
    const left = (await voip("getHistory", { limit: 500 })).calls.filter((call) => !before.has(call.callId) && call.peerUri.includes(`@${server?.address}`));
    for (const call of left) await voip("deleteCall", { callId: call.callId });
  });
  app.cleanup(() => server?.close());
  try {
    server = await startSipServer({ names: [ONE, TWO] });
    const add = async (name) => {
      const added = await app.rpc("AccountRpc.addAccount", server.accounts[name]);
      const { id } = added;
      app.cleanup(() => app.rpc("AccountRpc.removeAccount", { accountId: id }));
      await app.until(async () => (await server.registered(name)) && (await voip("listAccounts")).find((item) => item.accountId === id)?.state === "REGISTERED", `${name} is not signed in at the test exchange`, 60_000);
      return id;
    };
    one = await add(ONE);
    two = await add(TWO);
    app.cleanup(async () => { for (const call of await live()) await voip("hangup", { callId: call.callId }); });
    app.cleanup(() => (defaults?.voip ? app.rpc("AccountRpc.setDefault", { service: "voip", accountId: defaults.voip }) : app.rpc("AccountRpc.clearDefault", { service: "voip" })));
  } catch (error) { app.stopped = `The test exchange could not be used: ${error.message}`; }
}

try {
  // --- The line and its voicemail --------------------------------------------------------------------------------------
  const chosen = async () => (await app.rpc("AccountRpc.getDefaults")).voip;
  await app.test("The account menu chooses the line that places the calls", { job: "select-account", way: "person" }, async () => {
    await app.openFromLauncher();
    await eventually(async () => (await app.assistant("app.state.read", { id: "phone.state" })).value.registeredCount === 2, "Phone does not show both lines as ready");
    const menu = '[data-tb-item="phone.account"] button';
    await app.person([wait(menu), click(menu), wait(".oas-tb-popover"), { action: "click", selector: ".oas-tb-popover [role^=menuitem] span", words: { inside: "[role^=menuitem]", text: TWO } }]);
    await eventually(async () => (await chosen()) === two, "The line was not chosen");
  });
  await app.test("The Assistant chooses the other line", { job: "select-account", way: "assistant" }, async () => {
    await app.assistant("phone.account.select", { accountId: one });
    assert.equal(await chosen(), one);
  });
  await app.test("A line that does not exist is refused", { job: "select-account", way: "failure" }, async () => {
    await assert.rejects(app.assistant("phone.account.select", { accountId: randomUUID() }));
    assert.equal(await chosen(), one);
  });

  const box = async (id) => (await voip("getVoicemailStatus")).find((item) => item.accountId === id);
  await app.test("A line without a message says that there is none", { job: "read-voicemail-status", way: "failure" }, async () => {
    assert.equal((await box(two))?.newMessages ?? 0, 0);
  });
  await app.test("The Assistant reads that a message waits, on that line only", { job: "read-voicemail-status", way: "assistant" }, async () => {
    await server.leaveVoicemail(ONE);
    await eventually(async () => (await box(one))?.newMessages === 1, "The waiting message is not known");
    assert.equal((await box(two))?.newMessages ?? 0, 0);
  });
  await app.test("Voicemail shows the waiting message", { job: "read-voicemail-status", way: "person" }, async () => {
    await show("voicemail");
    await eventually(async () => (await app.person([{ action: "eval", code: `return [...document.querySelectorAll(".phone-row")].find((row) => row.textContent.includes(${attr(ONE)}))?.querySelector(".phone-row-sub").textContent.trim() ?? "";` }]))[0].includes("1"), "The page does not show the message");
  });

  // --- Two calls and transfer: what is least certain comes first -------------------------------------------------------
  await app.test("Answer & Hold takes a second call and holds the first; Switch goes back", { job: ["hold-and-answer", "switch-calls"], way: "person" }, async () => {
    const first = await callUp(NUMBERS.answers), second = await calledBy("0111");
    // The first is muted: the second one starts with the microphone on, and switching back finds the first muted.
    await app.person([wait(button("mute", first)), click(button("mute", first))]);
    await eventually(async () => (await of(first)).muted === true, "The microphone is still on");
    await app.person([wait(button("hold-answer", second)), click(button("hold-answer", second))]);
    await is(second, "ESTABLISHED"); await is(first, "HELD");
    await direction(NUMBERS.answers, HELD);
    assert.equal((await of(second)).muted, false, "The second call is shown as muted");
    await app.person([wait(button("swap", first)), click(button("swap", first))]);
    await is(first, "ESTABLISHED"); await is(second, "HELD");
    await direction(NUMBERS.answers, TALKING);
    assert.equal((await of(first)).muted, true, "The first call is no longer muted");
    assert.equal((await atExchange()).length, 2);
    await quiet();
  });
  await app.test("The Assistant answers a second call and switches back", { job: ["hold-and-answer", "switch-calls"], way: "assistant" }, async () => {
    const first = await callUp(NUMBERS.answers), second = await calledBy("0112");
    await voip("holdAndAnswer", { activeCallId: first, incomingCallId: second });
    await is(second, "ESTABLISHED"); await is(first, "HELD");
    await voip("swapCalls", { foregroundCallId: second, heldCallId: first });
    await is(first, "ESTABLISHED"); await is(second, "HELD");
    await direction(NUMBERS.answers, TALKING);
    await quiet();
  });
  await app.test("A second call that is not there leaves the first one talking", { job: ["hold-and-answer", "switch-calls"], way: "failure" }, async () => {
    const first = await callUp(NUMBERS.answers);
    await assert.rejects(voip("holdAndAnswer", { activeCallId: first, incomingCallId: randomUUID() }));
    await assert.rejects(voip("swapCalls", { foregroundCallId: first, heldCallId: randomUUID() }));
    await is(first, "ESTABLISHED");
    await direction(NUMBERS.answers, TALKING);
    await quiet();
  });

  const arrived = async () => ((await server.value("transferred")) || "").split(".").length - 1;
  const handedOn = async (count) => { await eventually(async () => (await arrived()) === count, "The call did not arrive at the other number"); await eventually(async () => !(await live()).length, "The call is still open here"); };
  await app.test("A call is handed on to another number and is over here", { job: "transfer-call", way: "person" }, async () => {
    const id = await calledBy("0113");
    await voip("answer", { callId: id }); await is(id, "ESTABLISHED");
    await app.person([wait(button("toggle-transfer", id)), click(button("toggle-transfer", id)), type(".phone-transfer-input", NUMBERS.other), click("[data-transfer-confirm]")]);
    await handedOn(1);
  });
  await app.test("The Assistant hands a call on", { job: "transfer-call", way: "assistant" }, async () => {
    const id = await calledBy("0114");
    await voip("answer", { callId: id }); await is(id, "ESTABLISHED");
    await voip("transfer", { callId: id, target: NUMBERS.other });
    await handedOn(2);
  });
  await app.test("Cancel hands nothing on, and a call that could not be handed on goes on here", { job: "transfer-call", way: "failure" }, async () => {
    const id = await callUp(NUMBERS.answers);
    await app.person([wait(button("toggle-transfer", id)), click(button("toggle-transfer", id)), type(".phone-transfer-input", NUMBERS.other), click("[data-transfer-cancel]"), wait(".phone-transfer-input", "absent")]);
    await assert.rejects(voip("transfer", { callId: randomUUID(), target: NUMBERS.other }));
    // A number that does not exist: the call comes back.
    await voip("transfer", { callId: id, target: NUMBERS.nobody });
    await is(id, "ESTABLISHED");
    assert.equal(await arrived(), 2);
    await quiet();
  });

  // --- Call and end ----------------------------------------------------------------------------------------------------
  await app.test("A typed number is called, and End ends the call on both sides", { job: ["place-call", "end-call"], way: "person" }, async () => {
    await show("dialpad");
    await app.person([type(FIELD, NUMBERS.answers), click("[data-dial]")]);
    const id = await idOf(NUMBERS.answers);
    await is(id, "ESTABLISHED");
    assert.deepEqual((await atExchange()).map((call) => call.number), [NUMBERS.answers]);
    await app.person([wait(button("hangup", id)), click(button("hangup", id))]);
    await is(id, "ENDED");
    await eventually(async () => !(await atExchange()).length, "The other side still has the call");
  });
  await app.test("The Assistant calls from the chosen line and ends the call while it rings", { job: ["place-call", "end-call"], way: "assistant" }, async () => {
    const { callId } = await voip("dial", { target: NUMBERS.rings, accountId: two });
    await eventually(async () => (await atExchange(TWO)).length === 1, "The call is not at the exchange");
    await voip("hangup", { callId });
    await is(callId, "ENDED");
    await eventually(async () => !(await atExchange(TWO)).length, "The other side still rings");
  });
  await app.test("A number that is busy or does not exist leaves no open call", { job: ["place-call", "end-call"], way: "failure" }, async () => {
    for (const number of [NUMBERS.busy, NUMBERS.nobody]) {
      await voip("dial", { target: number, accountId: one });
      await eventually(async () => !(await live()).length, `The call to ${number} is still open`);
    }
    await assert.rejects(voip("hangup", { callId: randomUUID() }));
  });

  // --- During a call ---------------------------------------------------------------------------------------------------
  await app.test("Hold, Resume, Mute and the keypad work in a call", { job: ["hold-call", "resume-call", "mute-call", "send-key-tones"], way: "person" }, async () => {
    const id = await callUp(NUMBERS.keys);
    await app.person([wait(button("hold", id)), click(button("hold", id))]);
    await is(id, "HELD"); await direction(NUMBERS.keys, HELD);
    await app.person([wait(".phone-active-status.held"), click(button("hold", id))]);
    await is(id, "ESTABLISHED"); await direction(NUMBERS.keys, TALKING);
    await app.person([wait(button("mute", id)), click(button("mute", id))]);
    await eventually(async () => (await of(id)).muted === true, "The microphone is still on");
    await app.person([wait(`${button("mute", id)} .phone-round.active`), click(button("mute", id))]);
    await eventually(async () => (await of(id)).muted === false, "The microphone is still off");
    await app.person([click(button("toggle-dtmf", id)), ...["1", "5", "*"].flatMap((key) => [click(`[data-dtmf-digit="${key}"]`), { action: "sleep", ms: 400 }])]);
    await eventually(async () => (await server.value("keys")) === "15*", "The other side did not hear the keys");
    await quiet();
  });
  await app.test("The Assistant holds, resumes, mutes and sends keys", { job: ["hold-call", "resume-call", "mute-call", "send-key-tones"], way: "assistant" }, async () => {
    const id = await callUp(NUMBERS.keys);
    await voip("hold", { callId: id }); await is(id, "HELD"); await direction(NUMBERS.keys, HELD);
    await voip("resume", { callId: id }); await is(id, "ESTABLISHED"); await direction(NUMBERS.keys, TALKING);
    for (const muted of [true, false]) { await voip("setMuted", { callId: id, muted }); assert.equal((await of(id)).muted, muted); }
    await voip("sendDtmf", { callId: id, digits: "42" });
    await eventually(async () => (await server.value("keys")) === "15*42", "The other side did not hear the keys");
    await quiet();
  });
  await app.test("A call that is over takes no hold, keys or mute, and a held one no mute", { job: ["hold-call", "resume-call", "mute-call", "send-key-tones"], way: "failure" }, async () => {
    const id = await callUp(NUMBERS.keys);
    await voip("hold", { callId: id });
    await assert.rejects(voip("setMuted", { callId: id, muted: true }));
    await quiet();
    const none = randomUUID();
    for (const [method, more] of [["hold"], ["resume"], ["setMuted", { muted: true }], ["sendDtmf", { digits: "9" }]]) await assert.rejects(voip(method, { callId: none, ...more }), method);
    assert.equal(await server.value("keys"), "15*42");
  });

  // --- Somebody calls --------------------------------------------------------------------------------------------------
  const ended = (digits, wanted) => eventually(async () => wanted.includes(await server.value(`caller${digits}`)), `The caller ${digits} was not told: ${wanted.join(" or ")}`);
  await app.test("An incoming call is answered, the next one declined", { job: ["answer-call", "decline-call"], way: "person" }, async () => {
    const id = await calledBy("0121");
    await app.person([wait(button("answer", id)), click(button("answer", id))]);
    await is(id, "ESTABLISHED");
    await quiet(); await ended("0121", ["ANSWER"]);
    const other = await calledBy("0122");
    await app.person([wait(button("reject", other)), click(button("reject", other))]);
    await is(other, "ENDED"); await ended("0122", ["BUSY", "CONGESTION", "CHANUNAVAIL"]);
  });
  await app.test("The Assistant answers one call and declines another", { job: ["answer-call", "decline-call"], way: "assistant" }, async () => {
    const id = await calledBy("0123");
    await voip("answer", { callId: id }); await is(id, "ESTABLISHED");
    await quiet(); await ended("0123", ["ANSWER"]);
    const other = await calledBy("0124");
    await voip("reject", { callId: other });
    await is(other, "ENDED"); await ended("0124", ["BUSY", "CONGESTION", "CHANUNAVAIL"]);
  });
  await app.test("A call that is not there can't be answered or declined; the one that rings goes on ringing", { job: ["answer-call", "decline-call"], way: "failure" }, async () => {
    const id = await calledBy("0125");
    for (const method of ["answer", "reject"]) await assert.rejects(voip(method, { callId: randomUUID() }));
    assert.equal((await of(id)).state, "INCOMING");
    await quiet();
  });

  await app.test("Closed during a call and opened again, Phone shows that call and its buttons work", { job: ["select-account", "read-voicemail-status", "place-call", "end-call", "hold-call", "resume-call", "mute-call", "send-key-tones", "transfer-call", "switch-calls", "hold-and-answer", "answer-call", "decline-call"], way: "reopen" }, async () => {
    const id = await callUp(NUMBERS.answers);
    await app.close();
    assert.equal((await of(id)).state, "ESTABLISHED");
    await app.openFromLauncher();
    await app.person([wait(button("hold", id)), wait(button("mute", id)), wait(button("toggle-dtmf", id)), wait(button("toggle-transfer", id)), click(button("hold", id))]);
    await is(id, "HELD");
    const second = await calledBy("0126");
    await app.person([wait(button("reject", second)), click(button("reject", second))]);
    await is(second, "ENDED");
    await app.person([wait(button("hangup", id)), click(button("hangup", id))]);
    await is(id, "ENDED");
    assert.deepEqual([await chosen(), (await box(one)).newMessages], [one, 1]);
    const kept = (await voip("getHistory", { limit: 500 })).calls.filter((call) => !before.has(call.callId));
    assert.equal(kept.find((call) => call.callId === second)?.disposition ?? "rejected", "rejected");
    assert.ok(kept.some((call) => call.callId === id));
  });
  for (const way of ["person", "assistant", "failure", "reopen"]) app.notRun("Take a call over from the Assistant", { job: "take-over-from-assistant", way }, "It needs a call that the Assistant is talking in, which costs money");
} finally { await app.finish(); }
