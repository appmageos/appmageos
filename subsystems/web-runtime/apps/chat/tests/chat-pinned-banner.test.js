// The pinned message stands above an open chat as soon as it is pinned, and goes when the pin goes.
import test from "node:test";
import assert from "node:assert/strict";
import { ChatStateStore } from "../src/client/ChatStateStore.js";
import { ChatMessageTimeline } from "../src/client/components/ChatMessageTimeline.js";
import { ScreenElement, withPage } from "./helpers/chat-screen.js";

const message = (id, text) => ({ id, conversationId: "c", senderIdentityId: "me", sentAt: "2026-12-25T10:00:00.000Z", parts: [{ kind: "text", textContent: text }] });

test("pinned, pinned again and taken away in the open chat", () => withPage(async () => {
  const store = new ChatStateStore({ rpc: async () => [], socket: { on() {}, off() {} } });
  try {
    const timeline = new ChatMessageTimeline(store), container = new ScreenElement(), inner = new ScreenElement();
    let banner = null;
    inner.querySelector = () => null; // the bubbles are not looked at here
    inner.insertAdjacentHTML = (where, html) => { assert.equal(where, "beforebegin"); banner = html || null; };
    container.querySelector = (selector) => (selector === "#btn-pinned-banner" && banner ? { remove() { banner = null; } } : null);
    Object.assign(store.state, { activeConversationId: "c", activeMessages: [message("m1", "the first"), message("m2", "the second")] });
    Object.assign(timeline, { container, _renderedInner: inner, _renderedConversationId: "c", _renderedPins: "", _renderedSig: new Map(store.state.activeMessages.map((m) => [m.id, timeline._messageSignature(m)])) });
    const pin = (id, pinned = true) => { store._handlePinUpdated("c", id, pinned); timeline._patchTimeline(store.state); };
    pin("m1");
    assert.match(banner, /the first/u);
    pin("m2");
    assert.match(banner, /\(2\)[\s\S]*the second/u, "the newest is shown");
    pin("m2", false);
    assert.match(banner, /\(1\)[\s\S]*the first/u);
    pin("m1", false);
    assert.equal(banner, null);
  } finally { store.destroy(); }
}));
