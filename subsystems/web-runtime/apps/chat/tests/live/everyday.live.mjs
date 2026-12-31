// Chat, the everyday jobs as a person does them: start a chat, write, edit, react, pin, find, tidy up and delete.
// Each job is also done the Assistant's way, has a failure case and is checked at the chat service, not in the window.
// Everything happens in chats that exist only on this computer, named with the word of this run: nobody is written to.
// With an account that reaches other people nothing is tried at all.
// Run: just test-apps-live --instance <n> --app org.appmage.Chat
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { LiveApp } from "./live-app.mjs";

const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Chat", name: "Chat" });
const word = `live${Date.now().toString(36)}`;
const address = (name) => `${name}.${word}@example.test`;
const attr = JSON.stringify;
const row = (item) => `.chat-list-card[data-conv-id=${attr(item.id)}]`;
const bubble = (id) => `.chat-message-row[data-msg-id=${attr(id)}]`;
const onMessage = (id, button) => `.${button}[data-msg-id=${attr(id)}]`;
const BOX = "#chat-composer-input", DIALOG = ".new-chat-modal";
const NO = '.oud-actions [data-action="cancel"]', YES = '.oud-actions [data-action="confirm"]';
const click = (selector) => ({ action: "click", selector });
const type = (selector, value) => ({ action: "type", selector, value });
const wait = (selector, state = "visible") => ({ action: "wait", selector, state, timeout: 15_000 });
const pause = (ms) => ({ action: "sleep", ms });
const see = async (code) => (await app.person([{ action: "eval", code }]))[0];
const box = () => see(`return document.querySelector(${attr(BOX)}).value;`);

const chat = (method, params = {}) => app.rpc(`ChatRpc.${method}`, params);
/** The chats of this run at the service, archived ones too. */
const mine = async () => (await Promise.all([false, true].map((isArchived) => chat("getConversations", { isArchived, limit: 1000 })))).flat().filter((item) => item.title.includes(word));
const named = async (name) => {
  const found = (await mine()).filter((item) => item.title === address(name));
  assert.ok(found.length < 2, `${name} is there ${found.length} times`);
  return found[0] || null;
};
const messages = (item) => chat("getMessages", { conversationId: item.id, limit: 200 });
const texts = async (item) => (await messages(item)).map((message) => message.text);
const said = async (item, text) => (await messages(item)).find((message) => message.text === text) || null;
const read = async (item, id) => (await messages(item)).find((message) => message.id === id);
const draft = async (item) => (await chat("getDraft", { conversationId: item.id }))?.text || "";
const refused = (answer, code) => assert.deepEqual([answer?.success, answer?.code], [false, code]);

app.cleanup(async () => {
  for (const item of await mine()) await chat("deleteConversation", { conversationId: item.id });
  assert.equal((await mine()).length, 0, "chats of this run are left");
});

const newChat = (name) => app.person([{ action: "click", selector: `button[data-command="chat.compose.open"]` }, wait(DIALOG), type("#input-recipient", name), click("#btn-create-new-chat")]);
const open = (item) => app.person([click(row(item)), wait(`${row(item)}.active`), wait(BOX), pause(300)]);
const details = () => app.person([click("#btn-header-info"), wait("#btn-close-info"), pause(300)]);
const closeDetails = () => app.person([click("#btn-close-info"), wait("#btn-close-info", "absent")]);
const answer = (button, more = []) => app.overlay([wait(button), ...more, click(button)]);

const sources = await chat("getSources");
if (sources.some((source) => source.providerType !== "local")) app.stopped = "There is a chat account on this machine: this script never runs beside one that reaches other people";

try {
  // --- Start a chat ----------------------------------------------------------------------------------------------------
  let anna, bert, hello;
  await app.test("New Message starts a chat that exists only here", { job: ["compose-open", "start-chat", "read-chats"], way: "person" }, async () => {
    await app.openFromLauncher();
    await newChat(address("anna"));
    anna = await app.until(() => named("anna"), "The chat is not at the service");
    assert.ok(sources.some((source) => source.id === anna.sourceId && source.providerType === "local"));
    await app.person([wait(DIALOG, "absent"), wait(BOX), wait(row(anna))]);
  });
  await app.test("A chat started by the Assistant is the same, and one person has one", { job: ["start-chat", "read-chats"], way: "assistant" }, async () => {
    const params = { email: address("bert"), title: address("bert"), sourceId: anna.sourceId };
    bert = await chat("createDirectConversation", params);
    assert.equal((await chat("createDirectConversation", params)).id, bert.id);
    assert.deepEqual([bert.kind, bert.sourceId], [anna.kind, anna.sourceId]);
    await app.person([wait(row(bert))]);
  });
  await app.test("A name that is nobody starts no chat, and Chat says what is missing", { job: ["compose-open", "start-chat", "read-chats"], way: "failure" }, async () => {
    const before = (await mine()).length;
    await newChat(`Nobody ${word}`);
    await app.person([wait("#new-chat-problem"), click("#btn-cancel-new-chat"), wait(DIALOG, "absent")]);
    assert.equal((await mine()).length, before);
  });

  await app.test("Ctrl+N opens the New Message window", { job: "compose-open", way: "person" }, async () => {
    await app.person([{ action: "key", selector: "body", key: "n", ctrl: true }, wait(DIALOG), click("#btn-cancel-new-chat"), wait(DIALOG, "absent")]);
  });
  await app.test("The Assistant opens the New Message window; closed again, nothing was started", { job: "compose-open", way: "assistant" }, async () => {
    const before = (await mine()).length;
    await app.assistant("chat.compose.open");
    await app.person([wait(DIALOG), click("#btn-cancel-new-chat"), wait(DIALOG, "absent")]);
    assert.equal((await mine()).length, before);
  });

  // --- Write -----------------------------------------------------------------------------------------------------------
  await app.test("A message is stored once, and says that it is only here", { job: ["send-message", "read-messages"], way: "person" }, async () => {
    await open(anna);
    await app.person([type(BOX, `hello ${word}`), click("#btn-send-message")]);
    hello = await app.until(() => said(anna, `hello ${word}`), "The message is not at the service");
    assert.deepEqual([hello.isFromSelf, hello.localState], [true, "local"]);
    await app.person([wait(bubble(hello.id))]);
    assert.equal(await box(), "");
    assert.deepEqual(await texts(anna), [`hello ${word}`]);
  });
  await app.test("The Assistant writes the same, and one key is one message", { job: ["send-message", "read-messages"], way: "assistant" }, async () => {
    const params = { conversationId: anna.id, text: `from the assistant ${word}`, sendKey: randomUUID() };
    await chat("sendMessage", params); await chat("sendMessage", params);
    assert.deepEqual(await texts(anna), [`hello ${word}`, params.text]);
    await app.person([wait(bubble((await said(anna, params.text)).id))]);
  });
  await app.test("An empty message and a file that isn't there send nothing", { job: ["send-message", "read-messages"], way: "failure" }, async () => {
    const before = await texts(anna);
    await app.person([type(BOX, "   "), click("#btn-send-message"), pause(1000)]);
    refused(await chat("sendMessage", { conversationId: anna.id, text: "" }), "EMPTY");
    const { home } = await app.rpc("FileManagerRpc.getUserDirectories");
    assert.ok(home, "no home folder");
    refused(await chat("sendMessage", { conversationId: anna.id, text: "with a file", media: [{ filePath: `${home}/never made ${word}.txt` }] }), "FILE_UNREADABLE");
    assert.deepEqual(await texts(anna), before);
  });

  // --- Open ------------------------------------------------------------------------------------------------------------
  const view = async () => (await app.assistant("app.state.read", { id: "chat.state", input: {} })).value;
  await app.test("A click opens the chat, and its details", { job: ["open-chat", "read-state"], way: "person" }, async () => {
    await open(bert);
    await details();
    assert.deepEqual([(await view()).activeConversationId, (await view()).rightPanel], [bert.id, "info"]);
    await closeDetails();
  });
  await app.test("The Assistant opens a chat with its details, or at one message", { job: ["open-chat", "open-message", "read-state"], way: "assistant" }, async () => {
    await app.assistant("chat.conversation.open", { conversationId: anna.id, details: true });
    assert.deepEqual([(await view()).activeConversationId, (await view()).rightPanel], [anna.id, "info"]);
    await app.assistant("chat.conversation.open", { conversationId: bert.id, details: false });
    assert.deepEqual([(await view()).activeConversationId, (await view()).rightPanel], [bert.id, null]);
    await app.assistant("chat.message.open", { conversationId: anna.id, messageId: hello.id });
    await app.person([wait(bubble(hello.id))]);
  });
  await app.test("A chat or message that isn't there is not opened, and the open one stays", { job: ["open-chat", "open-message", "read-state"], way: "failure" }, async () => {
    assert.equal((await app.assistant("chat.conversation.open", { conversationId: `none-${word}` })).success, false);
    assert.equal((await app.assistant("chat.message.open", { conversationId: `none-${word}`, messageId: `none-${word}` })).success, false);
    assert.equal((await view()).activeConversationId, anna.id);
  });

  // --- Half-written ----------------------------------------------------------------------------------------------------
  await app.test("What is half-written stays with its chat", { job: "write-draft", way: "person" }, async () => {
    await app.person([type(BOX, `later ${word}`)]);
    await app.until(async () => await draft(anna) === `later ${word}`, "The draft is not at the service");
    await open(bert);
    assert.equal(await box(), "");
  });
  await app.test("The Assistant writes into the box and sends nothing", { job: "write-draft", way: "assistant" }, async () => {
    await chat("saveDraft", { conversationId: bert.id, text: `for you to send ${word}` });
    await app.until(async () => await box() === `for you to send ${word}`, "It is not in the box");
    assert.deepEqual(await texts(bert), []);
  });
  await app.test("The Assistant doesn't write over what is there", { job: "write-draft", way: "failure" }, async () => {
    refused(await chat("saveDraft", { conversationId: anna.id, text: "something else" }), "DRAFT_CHANGED");
    assert.equal(await draft(anna), `later ${word}`);
  });

  await app.test("Written in two windows at the same moment, both texts stay", { job: "write-draft", way: "person" }, async () => {
    const first = app.target, both = [`from the first window ${word}`, `from the second window ${word}`];
    const carl = await chat("createDirectConversation", { email: address("carl"), title: address("carl"), sourceId: anna.sourceId });
    await app.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Chat", startupIntent: "new" });
    const other = await app.until(async () => (await app.windows()).find((item) => item.windowInstanceId !== first.windowInstanceId), "There is no second window");
    try {
      const second = await app.until(() => app.cli(["ui", "resolve", "--app-id", "org.appmage.Chat", "--window", other.windowInstanceId, "--command", "app.state.read"]), "The second window did not become ready");
      const windows = [first.controllerInstanceId, second.controllerInstanceId];
      const inFront = async (id) => { await app.rpc("DesktopWindowRpc.performAction", { id, action: "focus" }); await new Promise((go) => { setTimeout(go, 800); }); };
      const ids = [(await app.windows()).find((item) => item.windowInstanceId === first.windowInstanceId).id, other.id];
      for (const [i, window] of windows.entries()) { await inFront(ids[i]); await app.steps(window, [wait(row(carl)), click(row(carl)), wait(`${row(carl)}.active`), wait(BOX), pause(300)]); }
      // Both type at one moment of the clock, so neither knows of the other's text before it saves its own.
      // The last second is waited out in place: a timer in a window that is covered may come late.
      const at = Date.now() + 5000;
      const write = (text) => [{ action: "eval", code: `const late = ${at} - Date.now(); if (late < 0) throw new Error("Too late to write together"); await new Promise((go) => setTimeout(go, Math.max(0, late - 1200))); while (Date.now() < ${at}); const area = document.querySelector(${attr(BOX)}); area.value = ${attr(text)}; area.dispatchEvent(new Event("input", { bubbles: true })); return true;` }];
      await Promise.all(windows.map((window, i) => app.steps(window, write(both[i]))));
      const kept = await app.until(async () => { const text = await draft(carl); return both.every((one) => text.includes(one)) && text; }, "One of the two texts is lost");
      for (const window of windows) await app.until(async () => (await app.steps(window, [{ action: "eval", code: `return document.querySelector(${attr(BOX)}).value;` }]))[0] === kept, "A window shows something else than what is stored");
    } finally {
      await app.rpc("DesktopWindowRpc.performAction", { id: other.id, action: "close" });
      await app.until(async () => (await app.windows()).length === 1, "The second window did not close");
      await open(bert);
      await chat("deleteConversation", { conversationId: carl.id });
    }
  });

  // --- Edit ------------------------------------------------------------------------------------------------------------
  await app.test("An edited message has the new text", { job: "edit-message", way: "person" }, async () => {
    await open(anna);
    await app.person([wait(bubble(hello.id)), click(onMessage(hello.id, "btn-edit-msg"))]);
    await answer(YES, [wait(".oud-input"), type(".oud-input", `good morning ${word}`)]);
    await app.until(async () => (await read(anna, hello.id)).text === `good morning ${word}`, "The text did not change");
    assert.ok((await read(anna, hello.id)).editedAt);
  });
  await app.test("Edited by the Assistant it is the same message", { job: "edit-message", way: "assistant" }, async () => {
    await chat("editMessage", { messageId: hello.id, newText: `good evening ${word}` });
    assert.deepEqual(await texts(anna), [`good evening ${word}`, `from the assistant ${word}`]);
  });
  await app.test("Cancel, no text and an unknown message change nothing", { job: "edit-message", way: "failure" }, async () => {
    await app.person([click(onMessage(hello.id, "btn-edit-msg"))]);
    await answer(NO, [wait(".oud-input"), type(".oud-input", "not this")]);
    refused(await chat("editMessage", { messageId: hello.id, newText: " " }), "EMPTY");
    refused(await chat("editMessage", { messageId: `none-${word}`, newText: "x" }), "NOT_FOUND");
    assert.equal((await read(anna, hello.id)).text, `good evening ${word}`);
  });

  // --- React and pin ---------------------------------------------------------------------------------------------------
  const reactions = async (id) => (await read(anna, id)).reactions.map((item) => item.reaction);
  const pill = () => `${bubble(hello.id)} .reaction-pill`;
  await app.test("A reaction is there, and pressed again it is gone", { job: "react", way: "person" }, async () => {
    await app.person([click(onMessage(hello.id, "btn-quick-react"))]);
    await app.until(async () => (await reactions(hello.id)).length === 1, "The reaction is not at the service");
    await app.person([wait(pill()), click(pill())]);
    await app.until(async () => !(await reactions(hello.id)).length, "The reaction is still there");
  });
  await app.test("Of two reactions by the Assistant the last one counts", { job: "react", way: "assistant" }, async () => {
    for (const reaction of ["👍", "🎉"]) await chat("addReaction", { messageId: hello.id, reaction });
    assert.deepEqual(await reactions(hello.id), ["🎉"]);
  });
  await app.test("A reaction to nothing, or one that isn't there, is refused", { job: "react", way: "failure" }, async () => {
    refused(await chat("addReaction", { messageId: `none-${word}`, reaction: "👍" }), "NOT_FOUND");
    refused(await chat("removeReaction", { messageId: hello.id, reaction: "👍" }), "NOT_FOUND");
    assert.deepEqual(await reactions(hello.id), ["🎉"]);
  });
  const pins = async (item) => (await chat("getPinnedMessages", { conversationId: item.id })).map((pin) => pin.messageId);
  await app.test("A pinned message is at the top of its chat", { job: "pin-message", way: "person" }, async () => {
    await app.person([click(onMessage(hello.id, "btn-pin-msg"))]);
    await app.until(async () => (await pins(anna)).includes(hello.id), "The pin is not at the service");
    await app.person([wait("#btn-pinned-banner")]);
  });
  await app.test("The Assistant takes the pin away and sets it", { job: "pin-message", way: "assistant" }, async () => {
    await chat("unpinMessage", { conversationId: anna.id, messageId: hello.id });
    assert.deepEqual(await pins(anna), []);
    await chat("pinMessage", { conversationId: anna.id, messageId: hello.id });
    assert.deepEqual(await pins(anna), [hello.id]);
  });
  await app.test("A message is not pinned in another chat", { job: "pin-message", way: "failure" }, async () => {
    refused(await chat("pinMessage", { conversationId: bert.id, messageId: hello.id }), "NOT_FOUND");
    assert.deepEqual(await pins(bert), []);
  });

  // --- Find ------------------------------------------------------------------------------------------------------------
  const hit = () => `.chat-search-hit[data-message-id=${attr(hello.id)}]`;
  await app.test("Search finds the message and opens it", { job: ["find-message", "open-message"], way: "person" }, async () => {
    await open(bert);
    await app.person([{ action: "key", selector: "body", key: "f", ctrl: true }, wait(".oas-tb-search-input"), type(".oas-tb-search-input", `evening ${word}`), wait(hit()), click(hit()), wait(bubble(hello.id))]);
  });
  await app.test("The Assistant finds it too", { job: "find-message", way: "assistant" }, async () => {
    await app.assistant("chat.search.set", { query: `evening ${word}` });
    await app.person([wait(hit())]);
    assert.deepEqual((await chat("searchChat", { query: `evening ${word}` })).map((item) => item.messageId || item.id), [hello.id]);
  });
  await app.test("A word nobody wrote finds nothing, and an empty search shows the chats", { job: "find-message", way: "failure" }, async () => {
    await app.assistant("chat.search.set", { query: `nothing${word}` });
    await app.person([wait(".chat-search-hit", "absent")]);
    await app.assistant("chat.search.set", { query: "" });
    await app.person([wait(row(anna)), wait(row(bert))]);
  });

  // --- Pin, archive, mute, mark as unread -------------------------------------------------------------------------------
  const order = () => see('return [...document.querySelectorAll(".chat-list-card")].map((item) => item.dataset.convId);');
  await app.test("A pinned chat goes to the top, a mute asks for how long, an archived chat leaves the list", { job: ["pin-chat", "mute-chat", "archive-chat", "mark-unread"], way: "person" }, async () => {
    await open(anna);
    await details();
    await app.person([{ action: "check", selector: "#toggle-pin-conv", value: true }]);
    await app.until(async () => (await named("anna")).isPinned, "The chat is not pinned");
    await app.until(async () => { const shown = await order(); return shown.includes(anna.id) && shown.indexOf(anna.id) < shown.indexOf(bert.id); }, "The pinned chat is not above the other");
    await closeDetails();
    await open(bert);
    await details();
    await app.person([{ action: "check", selector: "#toggle-mute-conv", value: true }]);
    await answer('.oud-actions [data-action="8h"]');
    await app.until(async () => { const { isMuted, muteUntil } = await named("bert"); return isMuted && Date.parse(muteUntil) > Date.now(); }, "The chat is not muted for a time");
    await app.person([click("#btn-archive-conv"), wait(row(bert), "absent"), wait("#btn-archive-conv")]);
    assert.equal((await named("bert")).isArchived, true);
    await closeDetails();
    await open(anna);
    await details();
    await app.person([click("#btn-unread-conv")]);
    await app.until(async () => (await named("anna")).markedUnread, "The chat is not marked as unread");
  });
  await app.test("The Assistant changes it back, and marks a chat as unread", { job: ["pin-chat", "mute-chat", "archive-chat", "mark-unread"], way: "assistant" }, async () => {
    await chat("setConversationArchived", { conversationId: bert.id, isArchived: false });
    await chat("setConversationMuted", { conversationId: bert.id, isMuted: false });
    await chat("setConversationPinned", { conversationId: anna.id, isPinned: false });
    await app.assistant("chat.conversation.open", { conversationId: anna.id });
    await chat("markConversationUnread", { conversationId: bert.id });
    const now = await named("bert");
    assert.deepEqual([now.isArchived, now.isMuted, now.markedUnread, (await named("anna")).isPinned], [false, false, true, false]);
  });
  await app.test("A chat that isn't there can't be changed", { job: ["pin-chat", "mute-chat", "archive-chat", "mark-unread"], way: "failure" }, async () => {
    const flags = async () => (await mine()).map((item) => [item.id, item.isArchived, item.isPinned, item.isMuted].join()).sort();
    const before = await flags();
    for (const [method, more] of [["setConversationArchived", { isArchived: true }], ["setConversationPinned", { isPinned: true }], ["setConversationMuted", { isMuted: true }], ["markConversationUnread", {}]]) refused(await chat(method, { conversationId: `none-${word}`, ...more }), "NOT_FOUND");
    assert.deepEqual(await flags(), before);
  });

  // --- Filter and order ------------------------------------------------------------------------------------------------
  const both = async () => (await order()).filter((id) => [anna.id, bert.id].includes(id));
  await app.test("The menus above the list filter and sort it, and Clear shows everything", { job: ["filter-list", "arrange-list"], way: "person" }, async () => {
    await app.assistant("chat.conversation.open", { conversationId: anna.id });
    await chat("markConversationRead", { conversationId: anna.id });
    await chat("markConversationUnread", { conversationId: bert.id });
    await app.person([click("#btn-dropdown-status"), click('#menu-dropdown-status [data-status="unread"]'), wait(row(bert)), wait(row(anna), "absent")]);
    await app.person([click("#btn-filter-reset"), wait(row(anna)), wait(row(bert))]);
    await app.person([click("#btn-dropdown-sort"), click('[data-sort="alphabetical"]'), pause(1000)]);
    assert.deepEqual(await both(), [anna.id, bert.id]);
    await app.person([click("#btn-filter-reset"), pause(500)]);
  });
  await app.test("The Assistant filters and sorts the same way", { job: ["filter-list", "arrange-list"], way: "assistant" }, async () => {
    await app.assistant("chat.filter.set", { filter: "unread" });
    await app.person([wait(row(bert)), wait(row(anna), "absent")]);
    await app.assistant("chat.list.arrange", { reset: true, sort: "alphabetical", sourceId: anna.sourceId });
    await app.person([wait(row(anna)), wait(row(bert))]);
    assert.deepEqual(await both(), [anna.id, bert.id]);
    await app.assistant("chat.list.arrange", { reset: true });
  });
  await app.test("A filter or an account that doesn't exist changes nothing", { job: ["filter-list", "arrange-list"], way: "failure" }, async () => {
    await assert.rejects(app.assistant("chat.filter.set", { filter: "nonsense" }));
    await assert.rejects(app.assistant("chat.list.arrange", { sourceId: `none-${word}` }));
    await app.person([wait(row(anna)), wait(row(bert))]);
  });

  // --- Forward ---------------------------------------------------------------------------------------------------------
  await app.test("Forward puts the text into the other chat's box and sends nothing", { job: "forward-message", way: "person" }, async () => {
    await open(anna);
    await app.person([wait(bubble(hello.id)), click(onMessage(hello.id, "btn-forward-msg")), wait("#btn-cancel-forward"), click(row(bert)), wait(BOX)]);
    await app.until(async () => (await draft(bert)).includes(`good evening ${word}`), "The text is not in the other chat's box");
    assert.deepEqual(await texts(bert), []);
  });
  await app.test("The Assistant forwards the same way", { job: "forward-message", way: "assistant" }, async () => {
    const second = await said(anna, `from the assistant ${word}`);
    await app.assistant("chat.conversation.open", { conversationId: anna.id });
    await app.person([wait(bubble(second.id))]);
    await app.assistant("chat.message.forward", { messageId: second.id, toConversationId: bert.id });
    await app.until(async () => (await draft(bert)).includes(second.text), "The text is not in the other chat's box");
    assert.deepEqual(await texts(bert), []);
  });
  await app.test("A message that isn't there is not forwarded", { job: "forward-message", way: "failure" }, async () => {
    const before = await draft(bert);
    assert.equal((await app.assistant("chat.message.forward", { messageId: `none-${word}`, toConversationId: bert.id })).success, false);
    assert.equal(await draft(bert), before);
  });

  // --- Delete ----------------------------------------------------------------------------------------------------------
  await app.test("Delete asks, and Cancel keeps message and chat", { job: ["delete-message", "clear-chat", "delete-chat"], way: "failure" }, async () => {
    await open(anna);
    await app.person([wait(bubble(hello.id)), click(onMessage(hello.id, "btn-delete-msg"))]);
    await answer(NO);
    await details();
    for (const button of ["#btn-clear-conv", "#btn-delete-conv"]) {
      await app.person([click(button)]);
      await answer(NO);
    }
    await closeDetails();
    assert.ok(!(await read(anna, hello.id)).deletedAt);
    assert.ok(await named("anna"));
  });
  await app.test("Delete for me takes the message out of the chat and the search", { job: "delete-message", way: "person" }, async () => {
    const second = await said(anna, `from the assistant ${word}`);
    await app.person([click(onMessage(second.id, "btn-delete-msg"))]);
    await answer('.oud-actions [data-action="me"]');
    await app.until(async () => !(await read(anna, second.id)), "The message is still there");
    await app.person([wait(bubble(second.id), "absent")]);
    assert.deepEqual(await chat("searchChat", { query: second.text }), []);
  });
  await app.test("The Assistant deletes a message for everyone: its place says so", { job: "delete-message", way: "assistant" }, async () => {
    await chat("sendMessage", { conversationId: anna.id, text: `a mistake ${word}` });
    const { id } = await said(anna, `a mistake ${word}`);
    await chat("deleteMessage", { messageId: id });
    assert.ok((await read(anna, id)).deletedAt);
    await app.person([wait(`${bubble(id)} .chat-message-deleted`)]);
    refused(await chat("editMessage", { messageId: id, newText: "back" }), "DELETED");
  });
  await app.test("Clear Messages empties the chat and keeps it", { job: "clear-chat", way: "person" }, async () => {
    await chat("sendMessage", { conversationId: bert.id, text: `to be cleared ${word}` });
    await open(bert);
    await details();
    await app.person([click("#btn-clear-conv")]);
    await answer(YES);
    await app.until(async () => !(await texts(bert)).length, "The message is still there");
    assert.ok(await named("bert"));
    await closeDetails();
  });
  await app.test("Cleared by the Assistant it is the same", { job: "clear-chat", way: "assistant" }, async () => {
    await chat("sendMessage", { conversationId: bert.id, text: `once more ${word}` });
    await chat("clearConversation", { conversationId: bert.id });
    assert.deepEqual(await texts(bert), []);
    assert.ok(await named("bert"));
  });
  await app.test("Delete Chat takes the chat, its messages and what was half-written", { job: "delete-chat", way: "person" }, async () => {
    await open(bert);
    await details();
    await app.person([click("#btn-delete-conv")]);
    await answer(YES);
    await app.until(async () => !(await named("bert")), "The chat is still there");
    assert.deepEqual([await texts(bert), await draft(bert)], [[], ""]);
    assert.ok(await named("anna"), "the other chat stays");
  });
  await app.test("Deleted by the Assistant it is the same", { job: "delete-chat", way: "assistant" }, async () => {
    const clara = await chat("createDirectConversation", { email: address("clara"), title: address("clara"), sourceId: anna.sourceId });
    await chat("sendMessage", { conversationId: clara.id, text: `short ${word}` });
    await chat("deleteConversation", { conversationId: clara.id });
    assert.equal(await named("clara"), null);
    assert.deepEqual(await texts(clara), []);
  });

  await app.test("After closing and opening again all of it is still so", { job: ["compose-open", "start-chat", "read-chats", "send-message", "read-messages", "open-chat", "open-message", "read-state", "write-draft", "edit-message", "react", "pin-message", "find-message", "pin-chat", "mute-chat", "archive-chat", "mark-unread", "filter-list", "arrange-list", "forward-message", "delete-message", "clear-chat", "delete-chat"], way: "reopen" }, async () => {
    await chat("setConversationPinned", { conversationId: anna.id, isPinned: true });
    await app.close();
    await app.openFromLauncher();
    await app.person([wait(row(anna)), wait(row(bert), "absent"), wait(`${row(anna)} .pin-icon`)]);
    await open(anna);
    await app.person([wait(bubble(hello.id)), wait(pill()), wait("#btn-pinned-banner")]);
    assert.deepEqual([(await view()).activeConversationId, (await view()).filter, (await view()).sort], [anna.id, "all", "recent"]);
    assert.equal(await box(), `later ${word}`);
    assert.equal((await read(anna, hello.id)).text, `good evening ${word}`);
    assert.deepEqual((await chat("searchChat", { query: `evening ${word}` })).map((item) => item.messageId || item.id), [hello.id]);
  });
} finally {
  await app.finish();
}
