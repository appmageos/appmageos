// A language change replaces the labels on screen by comparing texts. A message that says only "Yes" is the
// sender's word, not a label: Chat, the Assistant and Office mark what people wrote with data-i18n-skip.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { TranslationManager } from "../src/client/core/TranslationManager.js";
import { ChatMessageTimeline } from "../../chat/src/client/components/ChatMessageTimeline.js";
import { ChatThreadPanel } from "../../chat/src/client/components/ChatThreadPanel.js";
import { ChatConversationList } from "../../chat/src/client/components/ChatConversationList.js";
import { OsAgentApp } from "../../agent/src/client/components/OsAgentApp.js";
import { AppTitlebar } from "../src/client/components/app-shell/TitlebarSlots.js";
import { ComponentBase } from "../src/client/core/ComponentBase.js";
import { DesktopComponentBase } from "../src/client/components/DesktopComponentBase.js";
import { AgentMessageTimeline } from "../../agent/src/client/components/AgentMessageTimeline.js";

const WORDS = { Yes: "Sí", Stopped: "Detenido", "Queued Follow-up": "Mensaje en cola", "Thought Process": "Razonamiento" };

function manager() {
  const tx = new TranslationManager({ Logger: class { info() {} warn() {} error() {} debug() {} } });
  tx.mergeLanguageDictionary(Object.fromEntries(Object.keys(WORDS).map(key => [key, key])), "en");
  tx.mergeLanguageDictionary(WORDS, "es");
  tx.availableLanguages = [{ code: "en", dir: "ltr" }, { code: "es", dir: "ltr" }];
  tx.loadTranslations = async () => {};
  tx.applyTranslations = () => {};
  tx.currentLanguage = "en";
  for (const key of Object.keys(WORDS)) tx.t(key);   // this window showed each word as a label too
  return tx;
}

function element(tag, attributes = {}) {
  const skips = () => "data-i18n-skip" in attributes || ["pre", "code", "textarea", "script", "style"].includes(tag);
  return { nodeType: 1, tag, attributes, childNodes: [], matches: skips, getAttribute: name => attributes[name] ?? null,
    hasAttribute: name => name in attributes, setAttribute(name, value) { attributes[name] = value; },
    removeAttribute(name) { delete attributes[name]; } };
}

/** The components' own markup as a small tree. */
function parse(html) {
  const root = element("body"), open = [root];
  for (const [, close, tag, rest, words] of html.matchAll(/<(\/?)([a-z][a-z0-9]*)((?:"[^"]*"|[^">])*)>|([^<]+)/giu)) {
    if (words !== undefined) { open.at(-1).childNodes.push({ nodeType: 3, nodeValue: words }); continue; }
    if (close) { while (open.length > 1 && open.pop().tag !== tag); continue; }
    const node = element(tag, Object.fromEntries([...rest.matchAll(/([a-z][a-z0-9-]*)(?:="([^"]*)")?/giu)].map(([, name, value]) => [name, value ?? ""])));
    open.at(-1).childNodes.push(node);
    if (!/\/$/u.test(rest) && !["img", "br", "input", "hr"].includes(tag)) open.push(node);
  }
  return root;
}
const words = node => (node.nodeType === 3 ? [node.nodeValue.trim()].filter(Boolean) : node.childNodes.flatMap(words));

async function toSpanish(t, tx, body) {
  const old = globalThis.document;
  globalThis.document = { documentElement: { setAttribute() {} }, body };
  t.after(() => { globalThis.document = old; });
  await tx.setLanguage("es", false);
  return words(body);
}
const count = (list, word) => list.filter(text => text === word).length;
const message = (id, more = {}) => ({ id, senderName: "Yes", sentAt: new Date().toISOString(), parts: [{ kind: "text", textContent: "Yes" }], ...more });

test("a chat message, its quote and its sender keep their words; the label beside them changes", async t => {
  const tx = manager();
  const timeline = Object.assign(Object.create(ChatMessageTimeline.prototype), { _activeIsGroup: true });
  const html = timeline._renderMessageBubble(message("m2", { replyToMessageId: "m1" }), false, new Map([["m1", message("m1")]]), []);
  const shown = await toSpanish(t, tx, parse(`${html}<button>${tx.t("Yes")}</button>`));
  assert.equal(count(shown, "Yes"), 4, "sender, quoted sender, quote and message");
  assert.equal(count(shown, "Sí"), 1, "the button");
});

test("the thread and the list of conversations keep names and messages", async t => {
  const tx = manager();
  const container = { innerHTML: "", classList: { add() {}, remove() {}, toggle() {} }, style: {}, querySelector: () => null, querySelectorAll: () => [] };
  const thread = Object.assign(Object.create(ChatThreadPanel.prototype), { container, callbacks: {} });
  try { thread.render({ isRightPanelOpen: true, rightPanelMode: "thread", activeThreadRootId: "r", activeMessages: [message("r")], threadMessages: [message("r"), message("a")] }); }
  catch (error) { if (!container.innerHTML) throw error; }   // binding its buttons needs a real page
  const list = Object.create(ChatConversationList.prototype);
  const card = list._renderItem({ id: "c", sourceId: "s", kind: "direct", title: "Yes", lastMessagePreview: "Yes" }, false);
  const shown = await toSpanish(t, tx, parse(container.innerHTML + card));
  assert.ok(count(shown, "Yes") >= 6, shown.join(" | "));
  assert.equal(count(shown, "Sí"), 0);
});

test("the Assistant's conversation keeps both sides' words; its labels change", async t => {
  const tx = manager();
  const timeline = Object.assign(Object.create(AgentMessageTimeline.prototype), { host: { t: (key, values) => tx.t(key, values) }, callbacks: {} });
  timeline._highlightCodeBlocks = () => {};
  timeline._fillMeta = () => {};
  const row = { classList: { add() {}, remove() {} } };
  const drawn = msg => {
    const attributes = {};
    const bubble = { attributes, innerHTML: "", set textContent(value) { this.innerHTML = value; }, querySelector: () => null, querySelectorAll: () => [],
      setAttribute(name, value) { attributes[name] = value; }, removeAttribute(name) { delete attributes[name]; } };
    const meta = { innerHTML: "", append() {}, appendChild() {} };
    try { timeline._fillMessageBody(row, bubble, meta, msg); } catch (error) { if (!bubble.innerHTML) throw error; }
    return `<div${"data-i18n-skip" in attributes ? " data-i18n-skip" : ""}>${bubble.innerHTML}</div>`;
  };
  const html = drawn({ id: "1", role: "user", content: "Yes" }) + drawn({ id: "2", role: "user", content: "Yes", queued: true })
    + drawn({ id: "3", role: "assistant", content: "<think>Yes</think>Yes", stopped: true });
  const shown = await toSpanish(t, tx, parse(html));
  assert.equal(count(shown, "Yes"), 4, shown.join(" | "));
  for (const label of ["Detenido", "Mensaje en cola", "Razonamiento"]) assert.equal(count(shown, label), 1, label);
});

test("what an approval asks for is never reworded: the person approves exactly what runs", async t => {
  const tx = manager();
  const container = { innerHTML: "", style: {}, querySelector: () => null, querySelectorAll: () => [] };
  const draw = approval => {
    const app = Object.create(OsAgentApp.prototype);
    Object.defineProperties(app, { t: { value: key => tx.t(key) }, approvalBannerContainer: { value: container }, pendingApproval: { value: approval } });
    container.innerHTML = "";
    try { app._renderApprovalBanner(); } catch (error) { if (!container.innerHTML) throw error; }
    return container.innerHTML;
  };
  const html = draw({ toolName: "shell", description: "Yes", formattedInput: "Yes\nStopped\nYes\nYes" });
  assert.match(html, /<ol class="aga-approval-code"/u);
  const shown = await toSpanish(t, tx, parse(html));
  assert.equal(count(shown, "Yes"), 4, "the description and three lines of the script");
  assert.equal(count(shown, "Stopped"), 1);
});

// Where each view writes what the person approves. A new view that draws approvals belongs here, with its mark.
const APPROVAL_WORDS = {
  "agent/src/client/components/OsAgentApp.js": [/<span class="aga-approval-what[^>]*data-i18n-skip>/u, /<ol class="aga-approval-code" data-i18n-skip>/u, /<pre class="aga-approval-code">/u,
    /<p class="aga-approval-plan-summary" data-i18n-skip>/u, /<ul class="aga-approval-plan-items" data-i18n-skip>/u],
  "agent/src/client/components/AgentSubAgentsPanel.js": [/words\.setAttribute\("data-i18n-skip", ""\);[^\n]*\n\s*words\.textContent = /u, /const all = document\.createElement\("pre"\)/u],
  "agent/src/client/components/AgentMessageTimeline.js": [/data-i18n-skip>\$\{escapeHtml\(msg\.approval\?\.description/u, /<pre class="aga-tool-detail-body">\$\{escapeHtml\(argsStr\)/u],
  "agent/src/client/components/AssistantIsland.js": [/data-voice-part="approval-title"[^>]* data-i18n-skip>/u, /data-voice-part="approval-detail"[^>]* data-i18n-skip>/u],
  "desktop-shell/src/client/components/overlays/OsNotificationCenter.js": [/<strong data-i18n-skip>\$\{this\.escapeHtml\(n\.title/u, /<p [^>]*data-i18n-skip>\$\{this\.escapeHtml\(n\.text/u],
  "desktop-shell/src/client/components/overlays/OsSystemOverlay.js": [/<strong data-i18n-skip><\/strong>/u, /<p data-i18n-skip><\/p>/u],
  "desktop-shell/src/client/components/overlays/OsUnifiedDialog.js": [/copy\.setAttribute\("data-i18n-skip", ""\)/u],
};

test("every view that draws an approval marks its words", () => {
  const apps = new URL("../../", import.meta.url);
  const drawing = fs.readdirSync(apps).flatMap(app => {
    const client = new URL(`${app}/src/client/`, apps);
    if (!fs.existsSync(client)) return [];
    return fs.readdirSync(client, { recursive: true }).filter(file => file.endsWith(".js") && !/(?:^|\/)(?:vendor|node_modules)\//u.test(file))
      .map(file => `${app}/src/client/${file}`)
      .filter(file => /aga-approval|approval-title|data-notification-action/u.test(fs.readFileSync(new URL(file, apps), "utf8")));
  });
  assert.deepEqual(drawing.filter(file => !APPROVAL_WORDS[file]), [], "name the view in APPROVAL_WORDS and mark what is approved with data-i18n-skip");
  for (const [file, marks] of Object.entries(APPROVAL_WORDS)) {
    const source = fs.readFileSync(new URL(file, apps), "utf8");
    for (const mark of marks) assert.match(source, mark, file);
  }
});

test("the page of an open document is the person's own text", () => {
  for (const [folder, name] of [["writer", "Writer"], ["sheets", "Sheets"]]) {
    const source = fs.readFileSync(new URL(`../../office/src/client/components/${folder}/${name}EngineAdapter.js`, import.meta.url), "utf8");
    assert.match(source, new RegExp(`this\\.canvasWrapper = this\\.el\\("div", "oof-${folder}-canvas-wrap"\\);\\n\\s*this\\.canvasWrapper\\.setAttribute\\("data-i18n-skip", ""\\)`, "u"), name);
  }
});

test("a name in the title bar stays as written; our own words beside it change", async t => {
  const tx = manager();
  const el = tag => Object.defineProperties(element(tag), {
    replaceChildren: { value(...nodes) { this.childNodes = nodes.map(node => (typeof node === "string" ? { nodeType: 3, nodeValue: node } : node)); } },
    textContent: { get() { return words(this).join(""); }, set(value) { this.childNodes = [{ nodeType: 3, nodeValue: value }]; } } });
  const title = spec => {
    const bar = Object.assign(Object.create(AppTitlebar.prototype), { spec: { title: spec }, order: [], appName: "Yes", titleText: el("span"),
      el, t: key => tx.t(key), scheduleLayout() {} });
    bar.sync();
    return bar;
  };
  let named = true;
  const changing = title({ text: () => (named ? { name: "Yes" } : "Yes") });
  named = false;
  changing.sync();   // the same letters, now our own word
  const body = el("body");
  body.childNodes = [title({ text: () => ({ name: "Yes" }) }), title({ crumbs: () => ["Stopped", { name: "Stopped" }] }), title({ text: () => "Yes" }), changing].map(bar => bar.titleText);
  assert.deepEqual(await toSpanish(t, tx, body), ["Yes", "Detenido", "›", "Stopped", "Sí", "Sí"]);
});

test("an element built with { name } is marked, one built with a text is not", t => {
  const old = globalThis.document;
  globalThis.document = { createElement: tag => element(tag) };
  t.after(() => { globalThis.document = old; });
  for (const Base of [ComponentBase, DesktopComponentBase]) {
    const written = Base.prototype.el("span", "row", { name: "Files" }), label = Base.prototype.el("span", "row", "Files");
    assert.deepEqual([written.textContent, written.hasAttribute("data-i18n-skip")], ["Files", true]);
    assert.deepEqual([label.textContent, label.hasAttribute("data-i18n-skip")], ["Files", false]);
    assert.equal(Base.prototype.el("span", "row", { name: undefined }).textContent, "");
  }
});
