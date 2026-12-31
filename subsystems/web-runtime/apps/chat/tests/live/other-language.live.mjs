// Chat in another language: its own words are translated; names of people and chats and what they wrote stay as they are,
// also when a name or a message is a word that Chat itself has. The chats exist only on this computer; the language is put back.
// Run: just test-apps-live --instance <n> --app org.appmage.Chat
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { LiveApp } from "./live-app.mjs";

const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Chat", name: "Chat" });
const chat = (method, params = {}) => app.rpc(`ChatRpc.${method}`, params);
const locale = () => app.rpc("OSConfigurationRpc.getSettings", { name: "locale" });
const word = `live${Date.now().toString(36)}`, NAME = "Settings", TEXT = "Delete", OTHER = "Search"; // Ajustes, Eliminar, Buscar
const before = await locale();
let chatId = null;
app.cleanup(async () => {
  await app.rpc("OSConfigurationRpc.saveSettings", { name: "locale", settings: before });
  assert.deepEqual(await locale(), before, "The language was not put back");
  if (chatId) await chat("deleteConversation", { conversationId: chatId });
});
const see = async (code) => (await app.person([{ action: "eval", code }]))[0];
/** The text of the first shown element of each kind. */
const shown = (kinds) => see(`return Object.fromEntries(Object.entries(${JSON.stringify(kinds)}).map(([name, selector]) => [name, [...document.querySelectorAll(selector)].find((item) => item.getClientRects().length)?.textContent.trim() ?? null]));`);
const click = (selector) => ({ action: "click", selector }), wait = (selector) => ({ action: "wait", selector, state: "visible", timeout: 15_000 });

const sources = await chat("getSources");
if (sources.some((source) => source.providerType !== "local")) app.stopped = "There is a chat account on this machine: this script never runs beside one that reaches other people";

try {
  await app.test("In Spanish, a chat named Settings and a message Delete keep their words", { job: ["read-chats", "read-messages"], way: "person" }, async () => {
    const item = await chat("createDirectConversation", { email: `anna.${word}@example.test`, title: NAME, sourceId: sources[0].id });
    chatId = item.id;
    for (const text of [OTHER, TEXT]) await chat("sendMessage", { conversationId: chatId, text, sendKey: randomUUID() });
    await app.rpc("OSConfigurationRpc.saveSettings", { name: "locale", settings: { ...before, language: "es" } });
    await app.openFromLauncher();
    const row = `.chat-list-card[data-conv-id=${JSON.stringify(chatId)}]`;
    await app.person([wait(row), click(row), wait("#chat-composer-input"), click("#btn-header-info"), wait("#btn-close-info")]);
    const last = (await chat("getMessages", { conversationId: chatId, limit: 9 })).find((message) => message.text === TEXT);
    await app.until(() => see('return document.documentElement.lang.startsWith("es");'), "The window is not in Spanish");
    await app.person([{ action: "sleep", ms: 1500 }]);
    assert.deepEqual(await shown({ list: `${row} .chat-card-title`, preview: `${row} .chat-card-preview`, header: ".chat-header-title", details: ".info-profile-name", message: `.chat-message-row[data-msg-id=${JSON.stringify(last.id)}] .part-text` }),
      { list: NAME, preview: TEXT, header: NAME, details: NAME, message: TEXT });
    // Its own words are in Spanish, so the names above were not simply left out.
    assert.equal(await see('return [...document.querySelectorAll("button, h1, h2, h3, h4, span, div")].some((item) => !item.children.length && !item.closest("[data-i18n-skip]") && /Nuevo mensaje|Mensajes|Chats|Buscar|Archivos/u.test(item.textContent + (item.title || "")));'), true, "Chat is not in Spanish");
    await app.person([click("#btn-close-info"), click(`.btn-pin-msg[data-msg-id=${JSON.stringify(last.id)}]`)]);
    await app.until(async () => (await shown({ pinned: ".pinned-banner-preview" })).pinned === TEXT, "The pinned message does not say its own word");
  });
} finally { await app.finish(); }
