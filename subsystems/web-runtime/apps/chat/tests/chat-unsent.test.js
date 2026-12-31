// Chat usage.md, "Behaviour > Sending" S3, S5, S6: what a person sees of a message that is not sent, and what its
// buttons do. Found 2026-12-22: one in doubt had the "Sent" tick, "taken by the server" was shown as delivered, and a
// failed one had no way to send it again or take it back.
import test from "node:test";
import assert from "node:assert/strict";
import { ChatMessageTimeline } from "../src/client/components/ChatMessageTimeline.js";

const REASON = { UNKNOWN: "It may have arrived.", REJECTED: "Not accepted.", OFFLINE: "No connection.", WAITING: "Waiting to be sent." };
const message = (localState, code = null) => ({
  id: "m1", isFromSelf: true, sentAt: "2026-12-22T10:00:00.000Z", localState, parts: [{ kind: "text", textContent: "hi" }],
  outbox: code && { id: "o1", status: localState, reason: { code, text: REASON[code], values: {} } }
});
function timeline(msg) {
  const calls = [];
  const store = { state: { activeMessages: [msg] } };
  for (const name of ["retryMessage", "markMessageSent", "deleteMessage"]) store[name] = async (...args) => { calls.push([name, ...args]); return { success: true }; };
  const view = new ChatMessageTimeline(store);
  return { view, calls, html: view._renderMessageBubble(msg, false) };
}
const title = (html) => /status-tick[^>]*title="([^"]*)"/u.exec(html)[1];
const buttons = (html) => [...html.matchAll(/data-outbox-action="(\w+)"/gu)].map((m) => m[1]);

/** Answers the OS dialogs of one test. */
async function answering(yes, run) {
  const asked = [], before = globalThis.window;
  globalThis.window = { AppMageDialog: { request: async (d) => { asked.push(d.message); return yes; } } };
  try { await run(asked); } finally { if (before === undefined) delete globalThis.window; else globalThis.window = before; }
}

test("S3: every state has its own true mark", () => {
  const mark = (state, code) => title(timeline(message(state, code)).html);
  assert.deepEqual(["sending", "sent", "server_acknowledged", "delivered", "read", "local"].map((s) => mark(s)), ["Sending…", "Sent", "Sent", "Delivered", "Read", "Only on this computer"]);
  assert.equal(mark("uncertain", "UNKNOWN"), "May have arrived");
  assert.equal(mark("failed", "REJECTED"), "Not sent");
  assert.equal(mark("waiting", "OFFLINE"), "Waiting to be sent");
});

test("S5, S6: the reason and the choices are on the message, and only there", () => {
  assert.deepEqual(buttons(timeline(message("failed", "REJECTED")).html), ["send", "delete"]);
  assert.deepEqual(buttons(timeline(message("uncertain", "UNKNOWN")).html), ["send", "sent", "delete"]);
  assert.ok(timeline(message("uncertain", "UNKNOWN")).html.includes(REASON.UNKNOWN));
  assert.deepEqual(buttons(timeline(message("sent")).html), []);
  assert.deepEqual(buttons(timeline(message("sending", "WAITING")).html), []);
  assert.ok(!/btn-reply-msg|btn-pin-msg|btn-quick-react/u.test(timeline(message("failed", "REJECTED")).html), "a message nobody has can be answered");
});

test("S6: one in doubt is sent again only after the person said yes", async () => {
  await answering(false, async (asked) => {
    const { view, calls } = timeline(message("uncertain", "UNKNOWN"));
    await view.outboxAction("send", "m1");
    assert.equal(asked.length, 1);
    assert.deepEqual(calls, []);
  });
  await answering(true, async () => {
    const { view, calls } = timeline(message("uncertain", "UNKNOWN"));
    await view.outboxAction("send", "m1");
    await view.outboxAction("sent", "m1");
    assert.deepEqual(calls, [["retryMessage", "m1", { sendAgain: true }], ["markMessageSent", "m1"]]);
  });
});

test("S5: Send again asks nothing when it did not go; a refusal is said in words", async () => {
  await answering(true, async (asked) => {
    const { view, calls } = timeline(message("failed", "REJECTED"));
    await view.outboxAction("send", "m1");
    assert.deepEqual([asked, calls], [[], [["retryMessage", "m1", { sendAgain: false }]]]);
    view.store.deleteMessage = async () => ({ success: false, code: "BEING_SENT", error: "This message is being sent right now." });
    await view.outboxAction("delete", "m1");
    assert.deepEqual(asked, ["Do not send this message? It is deleted.", "This message is being sent right now."]);
  });
});

test("a change of the outbox state redraws the message", () => {
  const view = new ChatMessageTimeline({ state: {} });
  assert.notEqual(view._messageSignature(message("failed", "REJECTED")), view._messageSignature(message("failed", "OFFLINE")));
});
