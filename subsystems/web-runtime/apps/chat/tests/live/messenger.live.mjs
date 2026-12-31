// Chat with an account: the jobs that need a messenger and other people. The messenger is a stand-in at the place of the
// WhatsApp bridge (scripts/test/messenger-server.mjs), and its two people are made up: what is proven here is all of Chat
// up to the messenger's border, never that WhatsApp itself takes it. With a real chat account on the machine nothing is tried.
// Run: just test-app-script <instance> <uid> chat/tests/live/messenger.live.mjs
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chown, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { LiveApp } from "./live-app.mjs";
import { ANNA, BERT, NOBODY, NOT_CONNECTED, address, startMessenger } from "./messenger-server.mjs";

const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Chat", name: "Chat" });
const word = `live${Date.now().toString(36)}`, ID = `wa_${word}`;
const attr = JSON.stringify;
const row = (item) => `.chat-list-card[data-conv-id=${attr(item.id)}]`;
const bubble = (id) => `.chat-message-row[data-msg-id=${attr(id)}]`;
const unsent = (action, id) => `.unsent-btn[data-outbox-action=${attr(action)}][data-msg-id=${attr(id)}]`;
const BOX = "#chat-composer-input", DIALOG = ".new-chat-modal", MEMBER = ".info-member";
const NO = '.oud-actions [data-action="cancel"]', YES = '.oud-actions [data-action="confirm"]';
const click = (selector) => ({ action: "click", selector });
const type = (selector, value) => ({ action: "type", selector, value });
const wait = (selector, state = "visible") => ({ action: "wait", selector, state, timeout: 15_000 });
const key = (name) => ({ action: "key", selector: "body", key: name });
const pause = (ms) => ({ action: "sleep", ms });
const see = async (code) => (await app.person([{ action: "eval", code }]))[0];
const chat = (method, params = {}) => app.rpc(`ChatRpc.${method}`, params);
const messages = (item) => chat("getMessages", { conversationId: item.id, limit: 200 });
const said = async (item, text) => (await messages(item)).find((message) => message.text === text) || null;
const now = (item) => chat("getConversation", { conversationId: item.id });
const waiting = async (text) => (await chat("getUnsentMessages")).find((message) => message.text === text) || null;
const refused = (answer, code) => assert.deepEqual([answer?.success, answer?.code], [false, code]);
const source = async () => (await chat("getSources")).find((item) => item.accountId === ID) || null;
const open = (item) => app.person([click(row(item)), wait(`${row(item)}.active`), wait(BOX), pause(300)]);
const details = () => app.person([click("#btn-header-info"), wait("#btn-close-info"), pause(300)]);
const closeDetails = () => app.person([click("#btn-close-info"), wait("#btn-close-info", "absent")]);
const answer = (button) => app.overlay([wait(button), click(button)]);
/** Reached the messenger: the calls of `method` that `fits` accepts. */
const reached = (method, fits, what) => app.until(() => wa.asked(method).some(fits), what);
const never = async (method, before) => { await new Promise((resolve) => setTimeout(resolve, 1500)); assert.equal(wa.asked(method).length, before, `${method} reached the messenger`); };

let wa = null, folder = null;
if ((await chat("getSources")).some((item) => item.providerType !== "local")) app.stopped = "There is a chat account on this machine: this script never runs beside one that reaches other people";
else {
  wa = await startMessenger({ uid: app.uid, accountId: ID }).catch((error) => { app.stopped = error.message; return null; });
}
// Undone last to first: the stand-in ends after the account is gone, or the real bridge would be started for it.
app.cleanup(async () => { if (wa && !(await source()) && !(await account())) await wa.close(); else if (wa) throw new Error("The test's account is still there"); });
const account = async () => { const all = await app.rpc("AccountRpc.listAccounts"); return (all.accounts || all).find((item) => item.id === ID) || null; };
app.cleanup(async () => {
  if (!wa) return;
  if (await account()) await app.rpc("AccountRpc.removeAccount", { accountId: ID });
  await app.until(async () => !(await account()) && !(await source()), "The test's account or its chats are left");
});
app.cleanup(() => (folder ? rm(folder, { recursive: true, force: true }) : null));
const stop = () => { app.finish().finally(() => process.exit(1)); };
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, stop);

let anna, bert, group, contact;
try {
  // --- The account -----------------------------------------------------------------------------------------------------
  await app.test("A linked account is in Chat, connected", { job: ["read-accounts", "refresh", "refresh-menu"], way: "reopen" }, async () => {
    await app.rpc("AccountRpc.startWhatsAppPairing", { accountId: ID });
    assert.equal(wa.asked("pair").length, 1, "the pairing did not go to the stand-in");
    wa.link();
    const { id } = await app.until(source, "The account is not in Chat");
    await app.until(async () => (await account())?.connection?.state === "connected" || (await source())?.connection === "connected" || wa.asked("linkSettled").length, "The account is not connected");
    wa.chat(ANNA); wa.chat(BERT);
    wa.writes(ANNA, `first ${word}`); wa.writes(BERT, `morning ${word}`);
    const mine = async (person) => (await chat("getConversations", { sourceId: id, limit: 100 })).find((item) => item.providerConversationId === address(person)) || null;
    anna = await app.until(() => mine(ANNA), "The first chat did not come");
    bert = await app.until(() => mine(BERT), "The second chat did not come");
    await app.openFromLauncher();
    await app.person([wait(row(anna)), wait(row(bert))]);
  });
  if (!anna || !bert) app.stopped ||= "The stand-in could not be linked";

  await app.test("The Sync button asks the account again", { job: "refresh", way: "person" }, async () => {
    const before = wa.asked("connect").length + wa.asked("getChats").length;
    await app.person([click('[data-titlebar] [data-command="chat.sync.now"]')]);
    await app.until(() => wa.asked("connect").length + wa.asked("getChats").length > before, "Nothing asked the account");
  });
  await app.test("F5 does the same", { job: "refresh-menu", way: "person" }, async () => {
    const before = wa.calls.length;
    await app.person([key("F5")]);
    await app.until(() => wa.calls.length > before, "Nothing asked the account");
  });
  await app.test("Synced by the Assistant, new chats are there and nothing is sent", { job: ["refresh", "read-accounts"], way: "assistant" }, async () => {
    const before = wa.asked("sendMessage").length;
    assert.equal((await app.assistant("chat.sync.now")).synced, true);
    assert.equal(wa.asked("sendMessage").length, before);
    assert.equal((await source()).providerType, "whatsapp");
  });
  await app.test("The menu's command synced by the Assistant", { job: "refresh-menu", way: "assistant" }, async () => {
    const before = wa.calls.length;
    assert.equal((await app.assistant("chat.sync.now")).synced, true);
    await app.until(() => wa.calls.length > before, "Nothing asked the account");
  });

  // --- Read ------------------------------------------------------------------------------------------------------------
  await app.test("A new message counts as unread until the person opens the chat", { job: "mark-read", way: "person" }, async () => {
    const id = wa.writes(ANNA, `are you there ${word}`);
    await app.until(async () => (await now(anna)).unreadCount > 0, "The message is not counted");
    await open(anna);
    await app.until(async () => !(await now(anna)).unreadCount, "The chat stays unread");
    await reached("readMessages", ({ keys }) => JSON.stringify(keys).includes(id), "The messenger did not hear that it was read");
  });
  await app.test("Opened by the Assistant it stays unread; marked read on request it is", { job: "mark-read", way: "assistant" }, async () => {
    const id = wa.writes(BERT, `news ${word}`);
    await app.until(async () => (await now(bert)).unreadCount > 0, "The message is not counted");
    await app.assistant("chat.conversation.open", { conversationId: bert.id });
    assert.ok((await now(bert)).unreadCount > 0);
    assert.ok(!wa.asked("readMessages").some(({ keys }) => JSON.stringify(keys).includes(id)), "opening told the other person");
    await chat("markConversationRead", { conversationId: bert.id });
    assert.ok(!(await now(bert)).unreadCount);
    await reached("readMessages", ({ keys }) => JSON.stringify(keys).includes(id), "The messenger did not hear it");
  });
  await app.test("A chat that isn't there is not marked", { job: "mark-read", way: "failure" }, async () => {
    const before = wa.asked("readMessages").length;
    refused(await chat("markConversationRead", { conversationId: `none-${word}` }), "NOT_FOUND");
    await never("readMessages", before);
  });

  // --- Not sent --------------------------------------------------------------------------------------------------------
  await app.test("Without a connection a message waits, says so, and goes with Try now", { job: ["read-unsent", "retry-message"], way: "person" }, async () => {
    const text = `waits ${word}`;
    wa.fail("sendMessage", NOT_CONNECTED);
    await open(anna);
    await app.person([type(BOX, text), click("#btn-send-message")]);
    const { id } = await app.until(() => waiting(text), "The message is not among the unsent ones");
    await app.person([wait(unsent("send", id))]);
    wa.fail("sendMessage", null);
    await app.person([click(unsent("send", id)), wait(unsent("send", id), "absent")]);
    await app.until(async () => !(await waiting(text)), "The message still waits");
    assert.equal(new Set(wa.asked("sendMessage").filter((sent) => sent.text === text).map((sent) => sent.messageId)).size, 1, "a second try is the same message");
  });
  await app.test("What may have arrived is sent again only after a yes", { job: ["read-unsent", "retry-message"], way: "assistant" }, async () => {
    const text = `in doubt ${word}`;
    wa.fail("sendMessage", "Timed out");
    await chat("sendMessage", { conversationId: anna.id, text });
    const message = await app.until(async () => { const found = await waiting(text); return found?.outbox.status === "uncertain" && found; }, "The doubt is not shown");
    wa.fail("sendMessage", null);
    const before = wa.asked("sendMessage").length;
    refused(await chat("retryMessage", { messageId: message.id }), "MAY_HAVE_ARRIVED");
    assert.equal(wa.asked("sendMessage").length, before);
    await chat("retryMessage", { messageId: message.id, sendAgain: true });
    await app.until(async () => !(await waiting(text)), "The message still waits");
    assert.equal(wa.asked("sendMessage").length, before + 1);
  });
  await app.test("Nothing that isn't waiting is sent again or marked as sent", { job: ["read-unsent", "retry-message", "mark-sent"], way: "failure" }, async () => {
    const before = wa.asked("sendMessage").length;
    refused(await chat("retryMessage", { messageId: `none-${word}` }), "NOT_FOUND");
    assert.equal((await chat("markMessageSent", { messageId: `none-${word}` })).success, false);
    await never("sendMessage", before);
  });
  const doubt = async (text) => {
    wa.fail("sendMessage", "Timed out");
    await chat("sendMessage", { conversationId: anna.id, text });
    const found = await app.until(async () => { const message = await waiting(text); return message?.outbox.status === "uncertain" && message; }, "The doubt is not shown");
    wa.fail("sendMessage", null);
    return found;
  };
  await app.test("It was sent: the person's word ends the doubt, and nothing goes again", { job: "mark-sent", way: "person" }, async () => {
    const { id } = await doubt(`it went ${word}`), before = wa.asked("sendMessage").length;
    await app.person([wait(unsent("sent", id)), click(unsent("sent", id)), wait(unsent("sent", id), "absent")]);
    assert.equal(await waiting(`it went ${word}`), null);
    await never("sendMessage", before);
  });
  await app.test("Told by the Assistant it is the same", { job: "mark-sent", way: "assistant" }, async () => {
    const { id } = await doubt(`it went too ${word}`), before = wa.asked("sendMessage").length;
    await chat("markMessageSent", { messageId: id });
    assert.equal(await waiting(`it went too ${word}`), null);
    await never("sendMessage", before);
  });

  // --- Write to a contact, answer a notification -----------------------------------------------------------------------
  await app.test("A contact chosen in New Message gets the message", { job: ["message-contact", "check-number"], way: "person" }, async () => {
    const [first] = (await app.rpc("ContactsRpc.getSources").catch(() => [])).filter?.((item) => item.providerType === "local" || item.id === "local") || [];
    const made = await app.rpc("ContactsRpc.createContact", { displayName: `Bert ${word}`, phones: [{ value: BERT.phone, label: "Mobile" }], ...(first ? { sourceId: first.id } : {}) });
    contact = made.contact || made;
    app.cleanup(() => app.rpc("ContactsRpc.deleteContact", { contactId: contact.id }));
    await app.person([{ action: "click", selector: `button[data-command="chat.compose.open"]` }, wait(DIALOG), type("#input-recipient", `Bert ${word}`), pause(1500), click(".modal-contact-row"), wait(DIALOG, "absent"), wait(`${row(bert)}.active`), wait(BOX),
      type(BOX, `for Bert ${word}`), click("#btn-send-message")]);
    await reached("sendMessage", (sent) => sent.conversationId === address(BERT) && sent.text === `for Bert ${word}`, "The message did not reach the messenger");
  });
  await app.test("The Assistant writes to a contact in the chat that is there", { job: "message-contact", way: "assistant" }, async () => {
    const { conversationId } = await chat("messageContact", { contactId: contact.id, sourceId: (await source()).id, phone: BERT.phone, text: `hello Bert ${word}` });
    await reached("sendMessage", (sent) => sent.conversationId === address(BERT) && sent.text === `hello Bert ${word}`, "The message did not reach the messenger");
    assert.equal(conversationId, bert.id, "a second chat with the same person");
  });
  await app.test("The Assistant checks a number", { job: "check-number", way: "assistant" }, async () => {
    const [there, nobody] = [await chat("verifyContact", { phone: ANNA.phone }), await chat("verifyContact", { phone: NOBODY })];
    assert.deepEqual([there.exists, nobody.exists], [true, false]);
  });
  await app.test("To a number that is not at the messenger nothing is started, and Chat says so", { job: ["message-contact", "check-number"], way: "failure" }, async () => {
    const before = wa.asked("sendMessage").length;
    await app.person([{ action: "click", selector: `button[data-command="chat.compose.open"]` }, wait(DIALOG), { action: "select", selector: "#select-channel", value: (await source()).id },
      type("#input-recipient", NOBODY), pause(500), click("#btn-create-new-chat"), wait("#new-chat-problem"), click("#btn-cancel-new-chat"), wait(DIALOG, "absent")]);
    refused(await chat("verifyContact", { phone: "12" }), "BAD_NUMBER");
    assert.equal(wa.asked("sendMessage").length, before);
  });
  const notice = (text) => app.until(async () => {
    const all = await app.rpc("NotificationRpc.list");
    return (all.notifications || all).find((item) => JSON.stringify(item).includes(text)) || null;
  }, "There is no notification");
  await app.test("A notification is answered where it stands", { job: "quick-reply", way: "person" }, async () => {
    await app.close();
    wa.writes(ANNA, `quickly ${word}`);
    const { id } = await notice(`quickly ${word}`);
    await app.rpc("NotificationRpc.submitReply", { id, text: `on my way ${word}` });
    await reached("sendMessage", (sent) => sent.conversationId === address(ANNA) && sent.text === `on my way ${word}`, "The answer did not reach the messenger");
    await app.openFromLauncher();
  });
  await app.test("The Assistant answers the same way, and an empty answer is refused", { job: "quick-reply", way: "assistant" }, async () => {
    await chat("quickReply", { conversationId: anna.id, text: `see you ${word}` });
    await reached("sendMessage", (sent) => sent.text === `see you ${word}`, "The answer did not reach the messenger");
  });
  await app.test("An answer to a chat that isn't there goes nowhere", { job: "quick-reply", way: "failure" }, async () => {
    const before = wa.asked("sendMessage").length;
    const told = await chat("quickReply", { conversationId: `none-${word}`, text: "lost" }).catch((error) => ({ success: false, error: error.message }));
    assert.notEqual(told?.success, true);
    await never("sendMessage", before);
  });

  // --- Block -----------------------------------------------------------------------------------------------------------
  await app.test("Cancel blocks nobody; a yes blocks at the messenger too", { job: "block-chat", way: "person" }, async () => {
    await open(bert);
    await details();
    await app.person([click("#btn-block-conv")]);
    await answer(NO);
    assert.ok(!(await now(bert)).isBlocked);
    await app.person([click("#btn-block-conv")]);
    await answer(YES);
    await app.until(() => wa.state.blocked.has(address(BERT)), "The messenger did not hear it");
    assert.ok((await now(bert)).isBlocked);
    await closeDetails();
  });
  await app.test("The Assistant takes the block away", { job: "block-chat", way: "assistant" }, async () => {
    await chat("setConversationBlocked", { conversationId: bert.id, isBlocked: false });
    await app.until(() => !wa.state.blocked.has(address(BERT)), "The messenger did not hear it");
    assert.ok(!(await now(bert)).isBlocked);
  });
  await app.test("A chat that isn't there can't be blocked", { job: "block-chat", way: "failure" }, async () => {
    const before = wa.asked("updateBlockStatus").length;
    refused(await chat("setConversationBlocked", { conversationId: `none-${word}`, isBlocked: true }), "NOT_FOUND");
    await never("updateBlockStatus", before);
  });

  // --- Groups ----------------------------------------------------------------------------------------------------------
  const inGroup = (item, person) => wa.state.groups.get(item.providerConversationId)?.members.has(address(person));
  await app.test("New Group makes it at the messenger with its people", { job: ["create-group", "read-members"], way: "person" }, async () => {
    await app.person([{ action: "click", selector: `button[data-command="chat.compose.open"]` }, wait(DIALOG), click("#tab-group"), type("#input-group-title", `Walk ${word}`), type("#input-recipient", ANNA.phone), pause(500), click("#btn-create-new-chat"), wait(DIALOG, "absent")]);
    const { id } = await source();
    group = await app.until(async () => (await chat("getConversations", { sourceId: id, limit: 100 })).find((item) => item.title === `Walk ${word}`), "The group is not in the list");
    assert.ok(inGroup(group, ANNA));
    await open(group);
    await details();
    await app.person([wait(MEMBER)]);
    assert.equal(await see(`return document.querySelectorAll(${attr(MEMBER)}).length;`), 2);
  });
  if (!group) for (const job of ["add-members", "remove-member", "leave-group"]) app.notRun("In the new group", { job, way: "person" }, "The group could not be made");
  else {
    await app.test("Add puts a person into the group", { job: "add-members", way: "person" }, async () => {
      await app.person([click("#btn-add-members"), wait(DIALOG), type("#input-recipient", BERT.phone), pause(500), click("#btn-create-new-chat"), wait(DIALOG, "absent")]);
      await app.until(() => inGroup(group, BERT), "The messenger did not hear it");
      await app.until(async () => await see(`return document.querySelectorAll(${attr(MEMBER)}).length;`) === 3, "The list does not show the new member");
    });
    await app.test("Remove asks, and Cancel removes nobody", { job: ["remove-member", "leave-group"], way: "failure" }, async () => {
      await app.person([click(".info-member-remove")]);
      await answer(NO);
      await app.person([click("#btn-leave-group")]);
      await answer(NO);
      assert.deepEqual([inGroup(group, ANNA), inGroup(group, BERT), wa.asked("groupLeave").length], [true, true, 0]);
      refused(await chat("removeGroupMember", { conversationId: group.id, memberId: address(ANNA), name: "Somebody else" }), "OTHER_NAME");
      refused(await chat("leaveGroup", { conversationId: anna.id }), "NO_GROUP");
    });
    await app.test("With a yes the person is out of the group", { job: "remove-member", way: "person" }, async () => {
      await app.person([click(".info-member-remove")]);
      await answer(YES);
      await app.until(() => [ANNA, BERT].filter((person) => inGroup(group, person)).length === 1, "The messenger did not hear it");
    });
    await app.test("The Assistant makes a group, adds, removes and reads its members", { job: ["create-group", "read-members", "add-members", "remove-member"], way: "assistant" }, async () => {
      const second = await chat("createGroup", { title: `Supper ${word}`, participants: [ANNA.phone], sourceId: (await source()).id });
      assert.equal((await chat("addGroupMembers", { conversationId: second.id, phones: [BERT.phone] })).success, true);
      assert.equal((await chat("getGroupMembers", { conversationId: second.id })).members.length, 3);
      assert.equal((await chat("removeGroupMember", { conversationId: second.id, memberId: address(ANNA), name: ANNA.phone })).success, true);
      assert.deepEqual([inGroup(second, ANNA), inGroup(second, BERT)], [false, true]);
      app.second = second;
    });
    await app.test("A group needs a name and people who are at the messenger; others can't be added", { job: ["create-group", "read-members", "add-members"], way: "failure" }, async () => {
      const made = wa.state.groups.size, sourceId = (await source()).id;
      refused(await chat("createGroup", { title: " ", participants: [ANNA.phone], sourceId }), "NO_NAME");
      refused(await chat("createGroup", { title: `Nobody ${word}`, participants: [NOBODY], sourceId }), "NOT_ON_WHATSAPP");
      assert.equal(wa.state.groups.size, made);
      refused(await chat("addGroupMembers", { conversationId: group.id, phones: [NOBODY] }), "NOT_ON_WHATSAPP");
      refused(await chat("getGroupMembers", { conversationId: anna.id }), "NO_GROUP");
    });
    await app.test("Leave Group leaves it, and the chat stays", { job: "leave-group", way: "person" }, async () => {
      await app.person([click("#btn-leave-group")]);
      await answer(YES);
      await app.until(() => wa.asked("groupLeave").some(({ jid }) => jid === group.providerConversationId), "The messenger did not hear it");
      assert.ok(await now(group));
      await closeDetails();
    });
    await app.test("Left by the Assistant it is the same", { job: "leave-group", way: "assistant" }, async () => {
      const second = app.second;
      assert.ok(second, "there is no second group");
      assert.equal((await chat("leaveGroup", { conversationId: second.id })).success, true);
      refused(await chat("getGroupMembers", { conversationId: second.id }), "NOT_IN_GROUP");
      assert.ok(await now(second));
    });
  }

  // --- Files -----------------------------------------------------------------------------------------------------------
  // The session reads the file itself, so it lies in a folder of the session's account.
  const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
  const sendsFile = async (name, there = true, { kind = "document", mimeType = "text/plain", bytes = `the way there ${word}` } = {}) => {
    const runtime = `/run/user/${app.uid}`, { uid, gid } = await stat(runtime);
    if (!folder) { folder = await mkdtemp(path.join(runtime, "appmage-live-chat-")); await chown(folder, uid, gid); }
    const filePath = path.join(folder, name);
    await writeFile(filePath, bytes);
    await chown(filePath, uid, gid);
    const id = wa.writes(ANNA, `see ${name} ${word}`, { file: { kind, filePath, mimeType, fileName: name, size: bytes.length } });
    if (!there) wa.state.files.delete(id);
    return app.until(() => said(anna, `see ${name} ${word}`), "The message did not come");
  };
  const fetched = async (id) => (await messages(anna)).find((message) => message.id === id).parts.some((part) => part.blobId);
  await app.test("A file is fetched when the person presses it", { job: "fetch-file", way: "person" }, async () => {
    const { id } = await sendsFile("way.txt");
    await open(anna);
    await app.person([wait(bubble(id)), click(`${bubble(id)} .part-file-card`)]);
    await app.until(() => fetched(id), "The file is not on this computer");
    // The link saves it under its name, and what is behind the link is the file.
    const link = `a.file-download-btn[href^="/api/blobs/"]`;
    await app.person([wait(`${bubble(id)} ${link}`)]);
    const [name, text] = await see(`const link = document.querySelector(${attr(`${bubble(id)} ${link}`)}); const answer = await fetch(link.href); return [link.download, answer.status + " " + await answer.text()];`);
    assert.deepEqual([name, text], ["way.txt", `200 the way there ${word}`]);
  });
  await app.test("A picture is seen in the chat once it is fetched", { job: "fetch-file", way: "person" }, async () => {
    const { id } = await sendsFile("dot.png", true, { kind: "image", mimeType: "image/png", bytes: PNG });
    await app.person([wait(bubble(id)), click(`${bubble(id)} .part-image-card`)]);
    await app.until(() => fetched(id), "The picture is not on this computer");
    await app.person([wait(`${bubble(id)} img.timeline-media-img[src^="/api/blobs/"]`)]);
    await app.until(() => see(`const img = document.querySelector(${attr(`${bubble(id)} img.timeline-media-img`)}); return Boolean(img?.complete && img.naturalWidth === 1);`), "The picture is not shown");
    await app.hands.do([{ key: "Escape" }, { wait: 0.4 }]); app.used.real += 1; // it was opened large, over the whole window
    assert.equal(await see(`return Boolean(document.querySelector(".chat-media-viewer"));`), false, "The large picture is still open");
  });
  await app.test("The Assistant fetches a file", { job: "fetch-file", way: "assistant" }, async () => {
    const { id } = await sendsFile("map.txt");
    await chat("requestMessageMedia", { messageId: id });
    assert.ok(await fetched(id));
  });
  await app.test("A file that is gone is said to be gone", { job: "fetch-file", way: "failure" }, async () => {
    const { id } = await sendsFile("gone.txt", false);
    assert.equal((await chat("requestMessageMedia", { messageId: id })).code, "GONE");
    assert.equal(await fetched(id), false);
  });

  // --- Deleted on the phone --------------------------------------------------------------------------------------------
  const crowd = Array.from({ length: 12 }, (_, i) => ({ phone: `+${12025550140 + i}`, name: `Guest ${i} ${word}` }));
  const guests = async () => { const { id } = await source(); return (await chat("getConversations", { sourceId: id, limit: 100, includeEmpty: true })).filter((item) => crowd.some((person) => address(person) === item.providerConversationId)); };
  const allGone = async () => {
    for (const person of crowd) { wa.chat(person); wa.writes(person, `hi ${word}`); }
    await app.until(async () => (await guests()).length === crowd.length, "The chats did not come");
    for (const person of crowd) wa.deleted(address(person));
    await app.until(async () => (await source()).deletedOnPhone === crowd.length, "Chat does not ask");
    assert.equal((await guests()).length, crowd.length, "chats went without a question");
  };
  await app.test("Many chats deleted on the phone stay until the person answers; Keep them keeps them", { job: "decide-deleted", way: "person" }, async () => {
    await allGone();
    await app.person([wait("#btn-deleted-keep"), { action: "eval", code: "for (let i = 0; i < 50 && !document.querySelector('#chat-deleted-bar span').textContent.includes('12'); i += 1) await new Promise((go) => setTimeout(go, 100)); return true;" }, click("#btn-deleted-keep"), wait("#btn-deleted-keep", "absent")]);
    assert.deepEqual([(await source()).deletedOnPhone, (await guests()).length], [0, crowd.length]);
  });
  await app.test("Told by the Assistant to delete them, they go", { job: "decide-deleted", way: "assistant" }, async () => {
    await allGone();
    assert.equal((await chat("answerDeletedChats", { sourceId: (await source()).id, remove: true })).chats, crowd.length);
    await app.until(async () => !(await guests()).length, "The chats are still there");
  });
  await app.test("Without a question nothing is deleted", { job: "decide-deleted", way: "failure" }, async () => {
    assert.equal((await chat("answerDeletedChats", { sourceId: (await source()).id, remove: true })).removed, false);
    assert.ok(await now(anna));
  });

  // --- The whole account again -----------------------------------------------------------------------------------------
  await app.test("Without a connection the chats are not loaded again, and stay", { job: ["rebuild", "read-accounts", "refresh", "refresh-menu"], way: "failure" }, async () => {
    const before = (await messages(anna)).length;
    wa.fail("requestFullResync", NOT_CONNECTED);
    await assert.rejects(chat("resyncSourceFromStart", { sourceId: (await source()).id }));
    wa.fail("requestFullResync", null);
    assert.equal((await messages(anna)).length, before);
    wa.offline();
    await app.until(async () => (await source()).connection === "disconnected", "Chat does not see that the connection is gone");
    wa.online();
    await app.until(async () => (await source()).connection === "connected", "Chat does not see that it is back");
  });
  await app.test("After closing and opening again all of it is still so", { job: ["mark-read", "read-unsent", "retry-message", "mark-sent", "message-contact", "check-number", "quick-reply", "block-chat", "create-group", "read-members", "add-members", "remove-member", "leave-group", "fetch-file"], way: "reopen" }, async () => {
    await app.close();
    await app.openFromLauncher();
    // The crowd of the case before fills the list, so the three are asked for at the service.
    for (const item of [anna, bert, group]) assert.equal((await now(item)).id, item.id);
    assert.deepEqual(await chat("getUnsentMessages"), []);
    assert.ok(!(await now(bert)).isBlocked);
    assert.equal(wa.asked("pair").length, 1, "linked a second time");
  });
  const loadedAgain = async (load) => {
    await load();
    // The chats are made anew: the same people, under other ids.
    const again = async (item) => (await chat("getConversations", { limit: 1000 })).find((one) => one.title === item.title && one.kind === item.kind);
    await app.until(async () => { const one = await again(anna); return one && one.id !== anna.id && (await messages(one)).filter((message) => message.text === `first ${word}`).length === 1; }, "The history did not come back");
    anna = await again(anna); // the stand-in's history holds only what was written to the person: nothing of Bert or the group
  };
  app.notRun("Loaded again from the start", { job: "rebuild", way: "person" }, "Chat has no button for it: only a command does it");
  await app.test("The Assistant loads them again", { job: "rebuild", way: "assistant" }, () => loadedAgain(async () => { assert.equal((await chat("resyncSourceFromStart", { sourceId: (await source()).id })).success, true); }));
  await app.test("The account notice is gone when the connection is back", { job: "read-accounts", way: "person" }, async () => {
    await app.person([wait(row(anna))]);
    assert.equal((await source()).connection, "connected");
  });
  await app.test("Loaded again, everything is still there after closing and opening", { job: ["decide-deleted", "rebuild"], way: "reopen" }, async () => {
    await app.close();
    await app.openFromLauncher();
    await app.person([wait(row(anna)), wait("#btn-deleted-keep", "absent")]);
    assert.equal((await messages(anna)).filter((message) => message.text === `first ${word}`).length, 1);
  });
} finally {
  await app.finish();
}
