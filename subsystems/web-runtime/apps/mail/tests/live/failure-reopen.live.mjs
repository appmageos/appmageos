// Mail's other jobs when they can't be done, and after Mail was closed and opened again. The jobs themselves are in
// other-jobs.live.mjs, the everyday ones in everyday.live.mjs. Run: just test-apps-live --instance <n> --app org.appmage.Mail
import assert from "node:assert/strict";
import path from "node:path";
import { mailbox } from "../helpers/live-mailbox.js";

const box = await mailbox();
const { app, rpc, imap, accountId } = box;
const own = async (command, input = {}) => { const answer = await app.assistant(command, input); return answer?.result ?? answer; };
const look = async (code) => (await app.person([{ action: "eval", code }]))[0];
const NONE = "no-such-id";
const surface = async () => { const all = await app.cli(["ui", "surfaces"]); return (all.surfaces || all).find((item) => item.controllerInstanceId === app.target.controllerInstanceId); };

/** All that Mail keeps for the test account, to see that a refused request changed nothing. */
const kept = async () => {
  const mails = [];
  for (const virtualFolder of ["all-inboxes", "archive", "sent", "drafts", "spam", "trash", "snoozed"]) {
    for (const m of await rpc("getMessages", { virtualFolder, limit: 200 })) if (m.accountId === accountId) mails.push([virtualFolder, m.id, m.subject, m.unread, m.starred]);
  }
  const { rules } = await rpc("getRules"), { templates } = await rpc("getTemplates"), settings = await rpc("getMailSettings");
  return { mails: mails.sort(), folders: [...imap.folders.keys()].sort(), rules, templates, settings, outbox: await rpc("getOutbox") };
};
/** What the caller is told is a refusal in words, not a fault of the program. */
const refused = async (act, what) => {
  let said = null;
  try { const answer = await act(); if (answer?.success !== false && answer?.ok !== false && answer?.deleted !== false) assert.fail(`${what} was accepted: ${JSON.stringify(answer)?.slice(0, 160)}`); said = answer.error || answer.message || JSON.stringify(answer); } catch (error) {
    if (error.code === "ERR_ASSERTION") throw error;
    said = error.message;
  }
  assert.doesNotMatch(String(said), /is not a function|Cannot read|undefined|SQLITE|\bat \S+\.m?js/u, `${what}: ${said}`);
};
const failure = (name, job, requests) => app.test(name, { job, way: "failure" }, async () => {
  const before = await kept();
  for (const [what, act] of requests) await refused(act, what);
  assert.deepEqual(await kept(), before, "A refused request changed something");
});

try {
  box.arrive("first", "First", { from: "Bob <bob@people.test>" });
  box.arrive("second", "Second", { from: "Ana <ana@people.test>" });
  await box.sync();
  const [first, second] = await Promise.all(["First", "Second"].map((subject) => box.there(subject)));
  await box.open();
  const MENU = ["filter-all", "filter-starred", "filter-unread", "selection-all", "selection-clear", "settings", "sync", "theme-toggle", "rules", "print"];

  // ---- What doesn't exist, or isn't open ----
  await failure("A menu entry that isn't in the menu is refused", MENU, [["The entry", () => app.cli(["ui", "semantic", JSON.stringify(app.target), "command", "app.menu.invoke", "--value", JSON.stringify("no-such-token")])]]);
  await failure("Without a composer nothing can be written, attached or discarded", ["composer-attach", "composer-attachment-remove", "composer-close", "composer-discard", "composer-read", "composer-recipients-set", "composer-sender-set", "composer-signature-set", "composer-template-insert", "composer-write", "send-undo"], [
    ["Attaching", () => own("mail.composer.attach", { path: "/etc/hostname" })], ["Taking off", () => own("mail.composer.attachment.remove", { filename: "x" })],
    ["Closing", () => own("mail.composer.close")], ["Discarding", () => own("mail.composer.discard")], ["Reading", () => own("mail.composer.read")],
    ["The people", () => own("mail.composer.recipients.set", { to: ["dee@people.test"] })], ["The sender", () => own("mail.composer.sender.set", { accountId })],
    ["The signature", () => own("mail.composer.signature.set", { name: "Short" })], ["The template", () => own("mail.composer.template.insert", { templateId: NONE })],
    ["The text", () => own("mail.composer.write", { body: "x" })], ["Undo", () => own("mail.send.undo")],
  ]);
  await own("mail.folder.open", { folder: "spam" }); // nothing is in it, so no mail is open
  await failure("Without an open mail nothing is saved, printed or shown", ["message-save", "pictures-show", "conversation-print"], [
    ["Saving", () => own("mail.message.save")], ["Pictures", () => own("mail.pictures.show")], ["Printing", () => own("mail.conversation.print")],
  ]);
  await own("mail.folder.open", { folder: "all-inboxes" });
  await failure("A folder, view, draft or file that isn't there is refused", ["folder-open", "view-set", "selection-set", "draft-open", "attachment-save", "read-mail-file", "save-mail-file-attachment"], [
    ["The folder", () => own("mail.folder.open", { folder: NONE })], ["The view", () => own("mail.view.set", { filter: NONE })], ["The selection", () => own("mail.selection.set", { messageIds: [NONE] })],
    ["The draft", () => own("mail.draft.open", { messageId: NONE })], ["The file of a mail", () => own("mail.attachment.save", { messageId: first.id, index: 9 })],
    ["The saved mail", () => rpc("readMailFile", { path: path.join(box.home, `${NONE}.eml`) })], ["The file in it", () => rpc("saveMailFileAttachment", { path: path.join(box.home, `${NONE}.eml`), index: 0 })],
  ]);
  await failure("A mail that isn't there is not read, flagged, moved, snoozed or deleted", ["read-mail", "read-conversation", "flag-mails", "move-mails", "trash-mail", "delete-mails", "snooze-mails", "unsubscribe"], [
    ["Reading", async () => (await rpc("getMessage", { messageId: NONE })) ?? { success: false }], ["The conversation", async () => { const r = await rpc("getThread", { threadId: NONE }); return (r?.messages || r)?.length ? r : { success: false }; }],
    ["Flags", () => rpc("batchSetFlags", { messageIds: [NONE], flags: { unread: false } })], ["Moving", async () => rpc("moveMessages", { messageIds: [NONE], targetFolderId: await box.folderId("Bills") })],
    ["Moving nowhere", () => rpc("moveMessages", { messageIds: [first.id], targetFolderId: NONE })], ["Trash", () => rpc("deleteMessage", { messageId: NONE })],
    ["Deleting", () => rpc("batchDeleteMessages", { messageIds: [NONE], permanent: true })], ["Snoozing", () => rpc("snoozeMails", { messageIds: [NONE], until: new Date(Date.now() + 3_600_000).toISOString() })],
    ["Leaving a list that isn't one", () => rpc("unsubscribe", { messageId: first.id, address: "leave@ads.test" })],
  ]);
  await failure("A folder needs a name, and only Trash and Spam are emptied", ["create-folder", "empty-folder"], [
    ["A folder without a name", () => rpc("createFolder", { accountId, name: " " })],
    ["Emptying the inbox", () => rpc("emptyFolder", { folder: "inbox", accountId })],
  ]);
  await failure("Senders, rules, templates and settings that make no sense are refused", ["block-sender", "unblock-sender", "preview-rule", "save-rule", "delete-rule", "undo-rule", "save-template", "delete-template", "set-mail-settings"], [
    ["A sender without an address", () => rpc("blockSender", { address: "nobody" })], ["Unblocking nobody", () => rpc("unblockSender", { address: "" })], ["A rule for every mail, shown", () => rpc("previewRule", { match: {} })],
    ["A rule for every mail", () => rpc("saveRule", { name: "All", match: {}, read: true, on: true })], ["An unknown rule", () => rpc("deleteRule", { id: NONE })], ["What no rule did", () => rpc("undoRule", { id: NONE })],
    ["A template without a name", () => rpc("saveTemplate", { name: "", bodyText: "x" })], ["An unknown template", () => rpc("deleteTemplate", { id: NONE })], ["A time that isn't one", () => rpc("setMailSettings", { undoSeconds: -5 })],
  ]);
  await failure("A mail that isn't in the Outbox is not sent, changed or dropped", ["retry-outbox", "edit-outbox", "discard-outbox", "mark-outbox-sent"], [
    ["Sending", () => rpc("retryOutbox", { id: NONE })], ["Changing", () => rpc("editOutbox", { id: NONE })], ["Dropping", () => rpc("discardOutbox", { id: NONE })], ["Marking", () => rpc("markOutboxSent", { id: NONE })],
  ]);

  // ---- Closed and opened again ----
  const settings = await rpc("getMailSettings");
  app.cleanup(() => rpc("setMailSettings", { undoSeconds: settings.undoSeconds }));
  await rpc("batchSetFlags", { messageIds: [first.id], flags: { unread: false, starred: true } });
  await rpc("moveMessages", { messageIds: [second.id], targetFolderId: await box.folderId("Bills") });
  await rpc("createFolder", { accountId, name: "Live folder" });
  await rpc("saveTemplate", { name: "Live template", subject: "S", bodyText: "Template text" });
  await rpc("saveRule", { name: "Live rule", match: { subject: "Bill" }, read: true, on: true });
  await rpc("blockSender", { address: "shop@ads.test" });
  app.cleanup(async () => {
    for (const rule of (await rpc("getRules")).rules.filter((item) => item.name === "Live rule")) await rpc("deleteRule", { id: rule.id });
    for (const item of (await rpc("getTemplates")).templates.filter((entry) => entry.name === "Live template")) await rpc("deleteTemplate", { id: item.id });
    await rpc("unblockSender", { address: "shop@ads.test" }).catch(() => {});
  });
  await rpc("setMailSettings", { accountId, signature: "Live signature", undoSeconds: 30 });
  await rpc("saveDraft", { accountId, to: ["dee@people.test"], subject: "Live draft", bodyText: "Draft text" });
  await app.until(async () => (await kept()).folders.includes("Live folder"), "The folder was not made");
  const before = await kept();
  await own("mail.compose.open"); await own("mail.composer.recipients.set", { to: ["dee@people.test"] }); await own("mail.composer.write", { subject: "Left open", body: "Words left open" });
  await own("mail.composer.close"); await box.there("Left open", "drafts");
  const withDraft = await kept();
  assert.equal(withDraft.mails.length, before.mails.length + 1);
  await app.close();
  await app.test("Flags, folders, drafts, rules, templates and settings are as they were", { job: ["flag-mails", "move-mails", "create-folder", "save-draft", "save-rule", "read-rules", "preview-rule", "save-template", "read-templates", "set-mail-settings", "read-mail-settings", "block-sender", "read-folders", "read-mails", "read-mail", "read-conversation", "read-outbox"], way: "reopen" }, async () => {
    await box.open();
    assert.deepEqual(await kept(), withDraft);
    assert.match((await rpc("getMessage", { messageId: first.id })).subject, /First/u);
    await app.person([{ action: "click", selector: `[data-toggle-account=${JSON.stringify(accountId)}]` }]); // its folders are folded away
    await app.until(() => look('return document.body.textContent.includes("Live folder");'), "The folder isn't in the sidebar");
    assert.equal(await look(`return Boolean(document.querySelector(${JSON.stringify(box.row(first.id))}));`), true);
  });
  await app.test("Mail opens with every mail shown, nothing selected and no composer, and its menu works", { job: [...MENU.filter((id) => id !== "print"), "view-set", "selection-set", "folder-open"], way: "reopen" }, async () => {
    const view = await own("mail.view.set", {});
    assert.equal(view.filter, "all");
    assert.deepEqual(await look('return [document.querySelectorAll(".mail-item-card .mail-item-checkbox:checked").length, Boolean(document.querySelector("#composer-editor"))];'), [0, false]);
    const ids = (await surface()).menus.entries.filter((entry) => entry.enabled).map((entry) => entry.stableId);
    for (const id of ["mail.filter.unread", "mail.settings", "mail.rules", "mail.sync", "mail.theme.toggle"]) assert.ok(ids.includes(id), `${id} is not offered`);
  });
  await app.test("The draft that was closed opens with its words and people", { job: ["composer-write", "composer-recipients-set", "composer-read", "composer-close", "composer-sender-set", "draft-open"], way: "reopen" }, async () => {
    await own("mail.draft.open", { messageId: (await box.there("Left open", "drafts")).id });
    const draft = await own("mail.composer.read");
    assert.deepEqual([draft.subject, draft.to], ["Left open", ["dee@people.test"]]);
    assert.match(draft.body, /Words left open/u);
    await own("mail.composer.discard"); await box.composerClosed();
  });
  await app.test("What was deleted stays deleted", { job: ["composer-discard", "trash-mail", "delete-folder", "delete-rule", "delete-template", "unblock-sender"], way: "reopen" }, async () => {
    await rpc("deleteFolder", { folderId: await box.folderId("Live folder") });
    await rpc("deleteRule", { id: (await rpc("getRules")).rules.find((rule) => rule.name === "Live rule").id });
    await rpc("deleteTemplate", { id: (await rpc("getTemplates")).templates.find((item) => item.name === "Live template").id });
    await rpc("unblockSender", { address: "shop@ads.test" });
    await rpc("deleteMessage", { messageId: first.id });
    await box.there("First", "trash");
    const now = await kept();
    await app.close(); await box.open();
    assert.deepEqual(await kept(), now);
    assert.ok(!now.folders.includes("Live folder") && await box.find("First") === null && await box.find("Left open", "drafts") === null);
  });

  // ---- The server is gone: last, it doesn't come back ----
  await app.test("Without its server Mail still shows what it has, and says that it can't check", { job: ["sync-now", "sync", "list-older", "read-mails", "search-mail", "read-folders"], way: "failure" }, async () => {
    const now = (await kept()).mails;
    await imap.close();
    const said = await rpc("syncNow", { accountId }).then((answer) => JSON.stringify(answer), (error) => error.message);
    assert.doesNotMatch(said, /ECONNREFUSED|is not a function/u);
    assert.deepEqual((await kept()).mails, now);
    const found = await rpc("searchMail", { search: "subject:First" });
    assert.ok((found.messages || found.results || found).some?.((m) => m.subject === "First") || found.length === 0);
  });
  app.notRun("Paper", { job: ["print", "conversation-print"], way: "reopen" }, "The print window belongs to the system: a script can't look into it or close it");
} finally { await app.finish(); }
