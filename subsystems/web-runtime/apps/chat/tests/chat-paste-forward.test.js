// Chat usage.md, "Pictures, copying and forwarding" (C1-C3). Found 2026-12-22: a picture could not be pasted or dropped,
// a message not be forwarded or copied, and a reaction not be taken back.
import test from "node:test";
import assert from "node:assert/strict";
import { ChatStateStore } from "../src/client/ChatStateStore.js";
import { ChatComposer } from "../src/client/components/ChatComposer.js";
import { ChatMessageTimeline } from "../src/client/components/ChatMessageTimeline.js";
import { ScreenElement, withPage } from "./helpers/chat-screen.js";

const setUp = (answers = {}) => {
  const calls = [];
  const store = new ChatStateStore({ rpc: async (method, params) => { calls.push([method, params]); return answers[method] ?? (/get(Messages|Pinned|Conv)/u.test(method) ? [] : null); }, socket: { on() {}, off() {} } });
  return { store, calls, files: (id) => store.compose.of(id).files.map((f) => f.filePath || f.blobId) };
};

test("C1: a pasted picture and dropped files belong to the chat they were put in", () => withPage(async () => {
  let give; const picture = new Promise((r) => { give = r; });
  const { store, files } = setUp({ "ClipboardRpc.read": picture });
  const composer = new ChatComposer(store);
  composer.mount(new ScreenElement()); composer._currentConversationId = "ann";
  let kept = 0; const event = (types, text = "") => ({ clipboardData: { types, getData: () => text }, preventDefault: () => { kept += 1; } });
  assert.equal(await composer._paste(event(["text/plain"], "hi")), null);
  assert.equal(kept, 0, "text is pasted by the box");
  const pasting = composer._paste(event(["Files"]));
  composer._currentConversationId = "ben"; // another chat is opened meanwhile
  give({ ok: true, kind: "image", path: "/p/clip.png" });
  await pasting;
  assert.deepEqual([kept, files("ann"), files("ben")], [1, ["/p/clip.png"], []]);
  const area = new ScreenElement(); composer.acceptDrops(area);
  await area.fire("drop", { dataTransfer: { getData: (t) => (t === "text/uri-list" ? "file:///p/a%20b.pdf" : ""), files: [{}] } });
  assert.deepEqual(files("ben"), ["/p/a b.pdf"]);
  composer.destroy(); store.destroy();
}));

test("C3: a forwarded message waits in the other chat's box, after what was there, and is not sent", () => withPage(async () => {
  const { store, calls, files } = setUp({ "ChatRpc.getDraft": { revision: 3, text: "half", attachments: [] } });
  store.state.activeConversationId = "ann";
  store.state.activeMessages = [{ id: "m", parts: [{ kind: "text", textContent: "look" }, { kind: "image", blobId: "b1", metadata: {} }] }, { id: "n", parts: [{ kind: "image" }] }, { id: "l", parts: [{ kind: "location" }] }];
  assert.deepEqual([store.startForward("n").success, store.startForward("l").success, store.state.forwarding], [false, false, null]);
  assert.equal(store.startForward("m").success, true);
  await store.forwardTo("ben");
  assert.deepEqual([store.compose.of("ben").text, files("ben"), store.state.forwarding, store.state.activeConversationId], ["half\nlook", ["b1"], null, "ben"]);
  assert.ok(!calls.some(([m]) => m === "ChatRpc.sendMessage"));
  store.destroy();
}));

test("C2: the same reaction again takes it back; copying says when it failed", async () => {
  const { store, calls } = setUp({ "ClipboardRpc.write": { ok: false } });
  store.state.activeMessages = [{ id: "m", parts: [{ kind: "text", textContent: "hi" }], reactions: [{ identityId: "ann", reaction: "👍" }] }];
  await store.toggleReaction("m", "👍");
  store._handleReactionAdded("m", "👍", "me"); store._handleReactionAdded("m", "👍", "me");
  assert.equal(store.state.activeMessages[0].reactions.length, 2);
  await store.toggleReaction("m", "👍");
  assert.deepEqual(calls.map(([m]) => m), ["ChatRpc.addReaction", "ChatRpc.removeReaction"]);
  assert.equal((await new ChatMessageTimeline(store).copyText("m")).success, false);
  assert.deepEqual(calls.at(-1), ["ClipboardRpc.write", { text: "hi" }]);
  store.destroy();
});
