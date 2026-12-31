// Chat usage.md, "Behaviour > Safe rendering": names, group subjects, message text, previews, search results,
// reactions and file names come from other people and are shown as plain text; markup in them never runs.
// Found 2026-12-12: the conversation list, header, info panel, thread panel, search hits, New Chat contacts,
// attachment chips, source names and reaction pills put these values into innerHTML unescaped.
import test from "node:test";
import assert from "node:assert/strict";
import { ChatConversationList } from "../src/client/components/ChatConversationList.js";
import { ChatConversationHeader } from "../src/client/components/ChatConversationHeader.js";
import { ChatInfoPanel } from "../src/client/components/ChatInfoPanel.js";
import { ChatThreadPanel } from "../src/client/components/ChatThreadPanel.js";
import { ChatMessageTimeline } from "../src/client/components/ChatMessageTimeline.js";
import { ChatComposer } from "../src/client/components/ChatComposer.js";

const EVIL = `<img src=x onerror="alert(1)">`;
const assertInert = (html, label) => {
  assert.ok(!/<img src=x/i.test(html), `${label}: raw markup reached the HTML: ${html.slice(0, 200)}`);
  assert.ok(html.includes("&lt;img src=x"), `${label}: the text is not shown literally`);
};

// A container that records innerHTML and gives inert stand-ins to event binding.
function fakeContainer() {
  const el = () => ({ addEventListener() {}, removeEventListener() {}, classList: { add() {}, remove() {}, toggle() {}, contains: () => false }, style: {}, dataset: {}, querySelector: () => null, querySelectorAll: () => [], setAttribute() {}, getAttribute: () => null });
  return Object.assign(el(), { innerHTML: "", querySelector: () => el(), querySelectorAll: () => [] });
}

const conv = { id: "c1", sourceId: "wa_acc", kind: "direct", providerConversationId: `${EVIL}@s.whatsapp.net`, title: EVIL, lastMessagePreview: EVIL, photoUrl: `/x" onerror="alert(1)` };

test("conversation list card and search hit show remote names and text literally", () => {
  const list = Object.create(ChatConversationList.prototype);
  assertInert(list._renderItem(conv, false), "list card");
  const card = list._renderItem(conv, false);
  assert.ok(!card.includes(`onerror="alert(1)"`), "avatar src/alt broke out of its attribute");
  assertInert(list._renderSearchItem({ conversationId: "c1", messageId: "m1", conversationTitle: EVIL, senderName: EVIL, textContent: EVIL, sentAt: new Date().toISOString() }, false), "search hit");
});

test("conversation header and info panel show the title literally", () => {
  const store = { getActiveConversation: () => conv };
  const header = Object.create(ChatConversationHeader.prototype);
  Object.assign(header, { store, container: fakeContainer(), callbacks: {} });
  header.render({ presences: {} });
  assertInert(header.container.innerHTML, "header");
  const info = Object.create(ChatInfoPanel.prototype);
  Object.assign(info, { store, container: fakeContainer(), callbacks: {} });
  info.render({ isRightPanelOpen: true, rightPanelMode: "info", sources: [], activeMessages: [] });
  assertInert(info.container.innerHTML, "info panel");
});

test("thread panel shows sender and text literally", () => {
  const thread = Object.create(ChatThreadPanel.prototype);
  Object.assign(thread, { container: fakeContainer(), callbacks: {} });
  const root = { id: "r", senderName: EVIL, sentAt: new Date().toISOString(), parts: [{ kind: "text", textContent: EVIL }] };
  thread.render({ isRightPanelOpen: true, rightPanelMode: "thread", activeThreadRootId: "r", activeMessages: [root], threadMessages: [{ ...root, id: "t" }] });
  assertInert(thread.container.innerHTML, "thread panel");
});

test("a reaction from another person is shown literally", () => {
  const tl = Object.create(ChatMessageTimeline.prototype);
  const html = tl._renderMessageBubble({ id: "m1", sentAt: new Date().toISOString(), parts: [{ kind: "text", textContent: "hi" }], reactions: [{ reaction: EVIL, identityId: "x" }] }, false);
  assertInert(html, "reaction");
  // Message text was already escaped before formatting; keep it that way.
  assertInert(tl._formatText(EVIL), "message text");
});

test("attachment chip shows a file name literally", () => {
  const composer = Object.create(ChatComposer.prototype);
  const chips = fakeContainer();
  Object.assign(composer, { container: { querySelector: () => chips } });
  composer._updateAttachmentChips([{ name: EVIL }]);
  assertInert(chips.innerHTML, "attachment chip");
});

test("the reply banner shows the sender and the text literally", () => {
  const banner = fakeContainer();
  const composer = Object.assign(Object.create(ChatComposer.prototype), { container: { querySelector: () => banner }, store: { clearReplyingTo() {} } });
  composer._updateReplyBanner({ senderName: EVIL, parts: [{ kind: "text", textContent: EVIL }] });
  assertInert(banner.innerHTML, "reply banner");
});

test("only a phone number gets a plus sign under the name of a chat", () => {
  const under = (conversation) => {
    const header = Object.create(ChatConversationHeader.prototype);
    const conv = { id: "c1", title: "Anna", ...conversation };
    Object.assign(header, { store: { getActiveConversation: () => conv, state: {} }, container: fakeContainer(), callbacks: {} });
    header.render({ presences: {} });
    return /chat-header-subtext[\s\S]*?<span>([^<]*)<\/span>/u.exec(header.container.innerHTML)?.[1];
  };
  assert.equal(under({ providerConversationId: "15550100@s.whatsapp.net" }), "+15550100");
  assert.equal(under({ phone: "+1 555 0100" }), "+1 555 0100");
  assert.ok(!/anna|\+/u.test(under({ providerConversationId: "anna@example.test" }) || ""));
});
