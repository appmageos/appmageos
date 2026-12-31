// Chat usage.md, "Behaviour > Photos, videos, voice notes and files" (M1, M2): what the person sees.
import test from "node:test";
import assert from "node:assert/strict";
import { ChatStateStore } from "../src/client/ChatStateStore.js";
import { ChatMessageTimeline } from "../src/client/components/ChatMessageTimeline.js";
import { withPage } from "./helpers/chat-screen.js";

const message = (kind) => ({ id: "m1", conversationId: "ann", sentAt: "2026-12-22T10:00:00.000Z", parts: [{ id: "p1", kind, mediaState: "metadata_only", metadata: {} }] });

test("M2: a file that can't be fetched says why in its place, and tapping it tries again", () => withPage(async () => {
  let answer = { fetched: false, code: "OFFLINE", error: "There is no connection to the chat service. Try again when it is back." }, asked = 0, open;
  const store = new ChatStateStore({ rpc: async () => { asked += 1; await new Promise((r) => { open = r; }); return answer; } });
  const view = new ChatMessageTimeline(store), msg = message("voice_note"); store.state.activeMessages = [msg];
  const seen = () => view._renderMessageBubble(msg, false), before = view._messageSignature(msg);
  const one = store.requestMessageMedia("m1"), two = store.requestMessageMedia("m1");
  assert.ok(seen().includes("Loading…"));
  open(); await one; await two;
  assert.equal(asked, 1);
  assert.ok(seen().includes(answer.error)); assert.notEqual(view._messageSignature(msg), before);
  answer = { fetched: true };
  const again = store.requestMessageMedia("m1"); open(); await again;
  assert.ok(!seen().includes("There is no connection"));
  store.destroy();
}));

test("M2: the viewer asks once, shows the reason instead of loading for ever, and has Try again", () => withPage(async (body) => {
  let asked = 0;
  const store = new ChatStateStore({ rpc: async () => { asked += 1; throw new Error("no"); } });
  store.state.activeMessages = [message("image")];
  const view = new ChatMessageTimeline(store);
  view._openMediaViewer("m1", 0);
  await new Promise((r) => setTimeout(r, 20));
  const stage = body.children.at(-1).querySelector(".cmv-stage");
  assert.ok(stage.innerHTML.includes("The file could not be fetched. Try again."), stage.innerHTML);
  assert.equal(asked, 1);
  await stage.querySelector(".cmv-retry").click(); await new Promise((r) => setTimeout(r, 20));
  assert.equal(asked, 2);
  view.destroy(); store.destroy();
}));
