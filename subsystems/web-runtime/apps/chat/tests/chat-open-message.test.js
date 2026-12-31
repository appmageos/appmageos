// Chat usage.md, "Behaviour > Search" (F2). Found 2026-12-22: a search result opened its chat at the end.
import test from "node:test";
import assert from "node:assert/strict";
import { ChatStateStore } from "../src/client/ChatStateStore.js";
import { ChatMessageTimeline } from "../src/client/components/ChatMessageTimeline.js";
import { withPage, ScreenElement } from "./helpers/chat-screen.js";

const message = (id) => ({ id, conversationId: "ann", isFromSelf: false, sentAt: "2026-12-20T10:00:00Z", localState: "received", parts: [{ kind: "text", textContent: id }] });

test("F2: the chat opens at the message; one too far back is said", () => withPage(async () => {
  const asked = [], old = ["old", "newer"].map(message), last = [message("last")];
  const store = new ChatStateStore({ rpc: async (m, p) => { if (m !== "ChatRpc.getMessages") return []; asked.push(p); return p.fromMessageId === "old" ? old : p.fromMessageId ? [] : last; }, socket: { on() {}, off() {} } });
  const box = new ScreenElement(), timeline = new ChatMessageTimeline(store), seen = [];
  ScreenElement.prototype.scrollIntoView = function () { seen.push(this); };
  try {
    timeline.mount(box);
    assert.deepEqual(await store.openMessage("ann", "old"), { success: true });
    assert.equal(asked[0].fromMessageId, "old");
    timeline.render(store.state);
    assert.deepEqual([seen.length, store.state.goTo, timeline._isAutoScrolling], [1, null, false]);
    const far = await store.openMessage("ann", "gone");
    assert.deepEqual([far.success, store.state.activeMessages[0].id], [false, "last"]);
    assert.match(far.error, /too far back/u);
  } finally { delete ScreenElement.prototype.scrollIntoView; store.destroy(); }
}));
