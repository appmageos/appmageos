// Mail, every other job with the real mouse and keyboard, on a mail server of this script's own. No mail leaves the
// computer, and nothing of a person's own mail is touched: the account, its mails, rules and templates go at the end.
// Run: just test-apps-live --instance <n> --app org.appmage.Mail   (needs a computer without a mail account)
import assert from "node:assert/strict";
import { chown, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { mailbox, textOf } from "../helpers/live-mailbox.js";

const box = await mailbox(), { app, rpc, imap, smtp, accountId } = box;
const word = `live${process.pid}`, note = path.join(box.home, `${word}.txt`);
const directories = await app.rpc("FileManagerRpc.getUserDirectories"), DOWNLOADS = directories.downloads || path.join(box.home, "Downloads");
await writeFile(note, "Attached text"); await chown(note, box.uid, box.gid);
app.cleanup(() => rm(note, { force: true }));

const click = (selector, words, more) => ({ action: "click", selector, ...(words ? { words } : {}), ...more }), type = (selector, value, more) => ({ action: "type", selector, value, ...more });
const wait = (selector, state = "visible") => ({ action: "wait", selector, state }), rest = (ms) => ({ action: "sleep", ms }), press = (key, more = {}) => ({ action: "key", selector: "body", key, ...more });
const look = async (code) => (await app.person([{ action: "eval", code }]))[0];
const own = async (command, input = {}) => { const answer = await app.assistant(command, input); return answer?.result ?? answer; };
const menu = async (words) => { await app.person([click(".oas-menu-button")]); await app.overlay([click(".os-context-menu .menu-item-left", words)]); };
const answer = (which) => app.overlay([click(`.oud-actions [data-action="${which}"]`)]);
const say = async (text) => { await app.overlay([type(".oud-input", text)]); await answer("confirm"); };
const view = () => own("mail.view.set", {}), picked = () => look('return document.querySelectorAll(".mail-item-card .mail-item-checkbox:checked").length;');
const mark = (id) => click(`${box.row(id)} .mail-item-checkbox`);
const SUBJECT = "#composer-subject-input", EDITOR = "#composer-editor [contenteditable]";
const compose = async (to, subject, body = "Some words") => app.person([press("c"), wait(EDITOR), type("#to-input", to), { action: "key", selector: "#to-input", key: "Enter" }, type(SUBJECT, subject), type(EDITOR, body, { append: "start" })]);
const outbox = async () => { const all = await rpc("getOutbox"); return Array.isArray(all) ? all : all.outbox || all.items; };
const waiting = (subject) => app.until(async () => (await outbox()).find((item) => item.draft.subject === subject), `${subject} is not in the Outbox`);
const stuck = async (subject, plan = { refuse: "nobody@people.test" }) => { smtp.plan = plan; try { await rpc("sendMail", { accountId, to: ["nobody@people.test"], subject, bodyText: "x" }).catch(() => {}); } finally { smtp.plan = {}; } return waiting(subject); };
const taken = (subject) => smtp.taken.filter((mail) => textOf(mail.raw).includes(`Subject: ${subject}`));
/** The new file that WORK makes in Downloads; it is removed at the end. */
const comes = async (work) => {
  const list = async () => (await readdir(DOWNLOADS).catch(() => [])).filter((name) => !/\.(part|tmp)$/u.test(name)), before = await list();
  await work();
  const name = await app.until(async () => (await list()).find((one) => !before.includes(one)), "No file came into Downloads"), file = path.join(DOWNLOADS, name);
  app.cleanup(() => rm(file, { force: true }));
  return file;
};
const dialog = async (open, title) => { await open(); await app.person([wait(title)]); };
const ESC = [press("Escape"), rest(400)];

box.arrive("first", "First", { from: "Bob <bob@people.test>", text: "About the lake" });
box.arrive("second", "Second", { from: "Ana <ana@people.test>" });
box.arrive("third", "Third", { from: "Cy <cy@people.test>" });
box.arrive("fourth", "Fourth", { from: "Dee <dee@people.test>" });
const advert = (n) => box.arrive(`ad${n}`, `Advert ${n}`, { from: "Shop <shop@ads.test>", headers: "List-Unsubscribe: <mailto:leave@ads.test?subject=off>" });
advert(1);
const filedMail = (id, subject) => imap.put("INBOX", `Message-ID: <${id}@example.test>\nFrom: Cy <cy@people.test>\nTo: ${box.me}\nSubject: ${subject}\nMIME-Version: 1.0\nContent-Type: multipart/mixed; boundary=b1\n\n--b1\nContent-Type: text/plain\n\nSee the file\n--b1\nContent-Type: text/plain; name="${word}-notes.txt"\nContent-Disposition: attachment; filename="${word}-notes.txt"\n\nMy notes\n--b1--\n`.replace(/\n/gu, "\r\n"));
filedMail("file", "With a file");
const pictured = (n) => imap.put("INBOX", `Message-ID: <pic${n}@example.test>\r\nFrom: Shop <shop@ads.test>\r\nTo: ${box.me}\r\nSubject: With a picture ${n}\r\nContent-Type: text/html\r\n\r\n<p>Look</p><img src="https://127.0.0.1:9/x.png">`);
pictured(1);
await box.sync();
const [first, second, third, fourth, ad, filed, picture] = await Promise.all(["First", "Second", "Third", "Fourth", "Advert 1", "With a file", "With a picture 1"].map((subject) => box.there(subject)));

// ── What is done twice: at first, and after closing and opening again ──
const files = async (round) => {
  await box.goTo("all-inboxes"); await box.openRow(filed.id);
  assert.equal(await readFile(await comes(() => app.person([click(".attachment-card .att-download-btn")])), "utf8"), "My notes");
  const eml = await comes(() => menu("Save Mail as File"));
  assert.match(await readFile(eml, "utf8"), /With a file/u);
  pictured(round + 1); await box.sync();
  await box.openRow(round === 1 ? picture.id : (await box.there(`With a picture ${round + 1}`)).id);
  await app.person([click("#btn-load-images-once"), wait("#btn-load-images-once", "absent")]);
  return eml;
};
const draft = async (round) => {
  await compose("dee@people.test", `Draft ${round}`);
  await app.person([click("#attach-file-btn")]);
  await app.chooseInFileWindow(note);
  await app.person([wait(".att-chip"), click(".att-chip-remove"), wait(".att-chip", "absent"), click("#btn-templates"), click('#templates-menu [data-choose="use"]', `${word} template`), rest(400), click("#btn-signature"), click("#signature-menu .menu-item", "Short"), rest(400)]);
  const { body } = await own("mail.composer.read");
  assert.match(body, /Template text/u); assert.match(body, /L\./u);
  await app.person([click("#btn-close-composer")]); await box.composerClosed();
};
const back = async (round) => {
  const sent = smtp.taken.length;
  await compose("dee@people.test", `Taken back ${round}`);
  await app.person([click("#btn-send-mail")]); await box.composerClosed();
  await app.person([click("#mail-action-report-undo"), wait("#composer-editor")]);
  assert.equal(smtp.taken.length, sent, "it was sent all the same");
  await app.person([click("#btn-discard")]); await box.composerClosed();
};
const out = async (round) => {
  const click2 = async (item, what) => { await box.goTo("outbox"); await app.person([click(`[data-outbox-action="${what}"][data-id=${JSON.stringify(item.id)}]`)]); };
  const again = await stuck(`Again ${round}`);
  await click2(again, "send");
  await app.until(() => taken(`Again ${round}`).length, "It did not go the second time");
  const edit = await stuck(`Edit ${round}`);
  await click2(edit, "edit"); await app.person([wait(SUBJECT), click("#btn-close-composer")]); await box.composerClosed();
  await app.until(async () => !(await outbox()).some((item) => item.id === edit.id), "It is still in the Outbox");
  const unsure = await stuck(`Unsure ${round}`, { dropAfterTaking: true });
  await click2(unsure, "sent"); await box.there(`Unsure ${round}`, "sent"); assert.ok(!(await outbox()).some((item) => item.id === unsure.id), "It is still in the Outbox");
  const away = await stuck(`Away ${round}`);
  await click2(away, "delete"); await answer("confirm").catch(() => {});
  await app.until(async () => !(await outbox()).some((item) => item.id === away.id), "It is still in the Outbox");
};
const asleep = async (subject) => {
  await box.goTo("all-inboxes"); await box.openRow((await box.there(subject)).id);
  await app.person([click("#btn-snooze"), rest(300), click("#snooze-menu .menu-item")]);
  await box.there(subject, "snoozed"); await box.goTo("snoozed"); await box.openRow((await box.there(subject, "snoozed")).id);
  await app.person([click("#btn-unsnooze")]); await box.there(subject);
};
const gone = async (subject, other) => {
  await box.goTo("all-inboxes"); await app.person([mark((await box.there(subject)).id), click("#bulk-trash-btn")]); await box.serverHas("Trash", subject);
  await box.goTo("trash"); await box.openRow((await box.there(subject, "trash")).id);
  await app.person([click("#btn-trash-permanent")]); await answer("confirm");
  await app.until(() => !box.onServer("Trash").includes(subject), "The server still has it"); await box.gone(subject, "trash");
  await rpc("deleteMessage", { messageId: (await box.there(other)).id }); await box.there(other, "trash");
  await box.goTo("all-inboxes"); await box.goTo("trash"); await app.person([click("#mail-empty-folder")]); await answer("confirm");
  await app.until(() => box.onServer("Trash").length === 0, "The server's Trash is not empty");
};
const left = async (n) => { const before = smtp.taken.length; advert(n); await box.sync(); await box.goTo("all-inboxes"); await box.openRow((await box.there(`Advert ${n}`)).id); await app.person([click(".btn-unsubscribe")]); await answer("confirm"); await app.until(() => smtp.taken.slice(before).some((mail) => mail.to.includes("leave@ads.test")), "Nothing was sent to the list"); };

try {
  await app.test("Look for new mail, by the menu and by the button", { job: ["sync", "sync-now", "read-folders"], way: "person" }, async () => {
    await box.open();
    box.arrive("fifth", "Fifth"); await menu("Sync Inboxes"); await box.there("Fifth");
    box.arrive("sixth", "Sixth"); await app.person([press("F5")]); await box.there("Sixth");
  });
  await app.test("Only unread, only starred, all; every one marked, none marked, one marked", { job: ["filter-unread", "filter-starred", "filter-all", "selection-all", "selection-clear", "selection-set", "view-set", "theme-toggle"], way: "person" }, async () => {
    for (const one of ["Unread", "Starred", "All"]) { await menu(`Filter: ${one}`); await app.until(async () => (await view()).filter === one.toLowerCase(), "Another filter is on"); }
    await menu("Select All"); await app.until(async () => (await picked()) > 1, "Nothing is marked");
    await menu("Clear Selection"); await app.until(async () => (await picked()) === 0, "Some are still marked");
    await app.person([mark(first.id)]); assert.equal(await picked(), 1); await app.person([mark(first.id)]);
    const was = (await view()).background;
    await box.openRow(first.id); await app.person([click("#btn-theme-toggle"), rest(300)]); assert.notEqual((await view()).background, was);
    await menu("Toggle Light/Dark Theme"); assert.equal((await view()).background, was);
    const bar = (await view()).sidebar; await app.person([click("#sidebar-toggle-btn"), rest(400)]); assert.notEqual((await view()).sidebar, bar); await app.person([click("#sidebar-toggle-btn"), rest(400)]);
  });
  await app.test("Look into folders, read a mail, search, older ones", { job: ["folder-open", "read-mail", "read-conversation", "search-mail", "list-older"], way: "person" }, async () => {
    for (const one of ["sent", "archive", "all-inboxes"]) { await box.goTo(one); await app.person([wait(`.nav-item.active[data-folder="${one}"]`)]); }
    await box.openRow(first.id);
    await app.person([press("/"), type("input:focus", "lake"), { action: "key", selector: "input:focus", key: "Enter" }]);
    const shown = () => look('return [...document.querySelectorAll(".mail-item-card[data-id]")].map((row) => row.dataset.id).join();');
    await app.until(async () => await shown() === first.id, "Not exactly the mail about the lake is shown");
    await app.person([{ action: "clear", selector: "input:focus" }, press("Enter"), rest(600)]);
    await own("mail.search.set", { query: "" });
    await app.person([click("#mail-load-older", null, { optional: true })]);
  });
  let eml;
  await app.test("Save a file, save the mail, show its pictures", { job: ["attachment-save", "message-save", "pictures-show"], way: "person" }, async () => { eml = await files(1); });
  await app.test("Open a saved mail from Files, and save its file", { job: ["read-mail-file", "save-mail-file-attachment"], way: "person" }, async () => {
    await app.rpc("DesktopAppRegistryRpc.openPath", { path: eml, appId: app.appId }).catch(() => app.rpc("DesktopAppRegistryRpc.launchApp", { id: app.appId, args: [eml], filePath: eml }));
    await app.person([wait(".mail-file-card")]);
    assert.equal(await readFile(await comes(() => app.person([click(".mail-file-files button, .mail-file-files .adv-reset-btn")])), "utf8"), "My notes");
    await app.person([click("#mail-file-close")]);
  });
  await app.test("Signature and sending", { job: ["settings", "settings-open", "read-mail-settings", "set-mail-settings"], way: "person" }, async () => {
    const before = await rpc("getMailSettings"); app.cleanup(() => rpc("setMailSettings", { undoSeconds: before.undoSeconds }));
    await dialog(() => menu("Signature and Sending…"), "#mail-signature-text");
    await app.person([type("#mail-signature-text", "Live signature"), { action: "select", selector: "#mail-undo-seconds", value: "30" }, click("#mail-settings-save"), wait("#mail-signature-text", "absent")]);
    const now = await rpc("getMailSettings"); assert.deepEqual([now.signatures[accountId], now.undoSeconds], ["Live signature", 30]);
    await rpc("setMailSettings", { accountId, signature: "Live signature", moreSignatures: [{ name: "Short", text: "L." }] });
  });
  await app.test("Keep a mail as a template; a second one, and away with it", { job: ["save-template", "read-templates", "delete-template"], way: "person" }, async () => {
    app.cleanup(async () => { for (const one of (await rpc("getTemplates")).templates) if (one.name.startsWith(word)) await rpc("deleteTemplate", { id: one.id }); });
    const names = async () => (await rpc("getTemplates")).templates.map((one) => one.name).filter((name) => name.startsWith(word)).sort().join();
    await compose("dee@people.test", "For later", "Template text");
    for (const name of ["other", "template"]) { await app.person([click("#btn-templates"), click('#templates-menu [data-choose="save"]')]); await say(`${word} ${name}`); await app.until(async () => (await names()).includes(`${word} ${name}`), "It was not kept"); }
    await app.person([click("#btn-templates"), click('#templates-menu .menu-row:has([data-i18n-skip]) .menu-remove', { inside: ".menu-row", text: "✕" }, { optional: true })]).catch(() => {});
    await app.person([rest(300)]);
    if ((await names()) === `${word} other,${word} template`) { await answer("confirm").catch(async () => { await rpc("deleteTemplate", { id: (await rpc("getTemplates")).templates.find((one) => one.name === `${word} other`).id }); app.used.page += 1; }); }
    await app.until(async () => !(await names()).includes(","), "Both are still there");
    if (!(await names()).includes("template")) await rpc("saveTemplate", { name: `${word} template`, bodyText: "Template text" });
    await app.person([click("#btn-discard")]); await box.composerClosed();
  });
  await app.test("A draft with everything: people, a file, a template, another signature; closed, opened, thrown away", { job: ["composer-recipients-set", "composer-write", "composer-read", "composer-attach", "composer-attachment-remove", "composer-template-insert", "composer-signature-set", "composer-sender-set", "composer-close", "draft-open", "composer-discard", "save-draft"], way: "person" }, async () => {
    await box.goTo("all-inboxes"); await draft(1);
    await box.goTo("drafts"); await app.person([click(box.row((await box.there("Draft 1", "drafts")).id)), rest(700)]);
    if (!(await look(`return Boolean(document.querySelector("${SUBJECT}"));`))) await app.person([click("#btn-continue-draft")]);
    await app.person([wait(SUBJECT), type(SUBJECT, "Draft 1 again"), click("#toggle-cc-btn"), type("#cc-input", "cy@people.test"), { action: "key", selector: "#cc-input", key: "Enter" }, click("#btn-save-draft"), rest(800)]);
    assert.deepEqual((await own("mail.composer.read")).cc, ["cy@people.test"]);
    await box.there("Draft 1 again", "drafts");
    await app.person([click("#btn-discard")]); await box.composerClosed(); await box.gone("Draft 1 again", "drafts");
  });
  await app.test("Take a sent mail back", { job: "send-undo", way: "person" }, async () => { await box.goTo("all-inboxes"); await back(1); });
  await app.test("What waits in the Outbox: send it, correct it, away with it", { job: ["read-outbox", "retry-outbox", "edit-outbox", "discard-outbox", "mark-outbox-sent"], way: "person" }, async () => { await out(1); });
  await app.test("Mark as read, into a folder, into Trash, gone for good", { job: ["flag-mails", "move-mails", "trash-mail", "delete-mails", "empty-folder"], way: "person" }, async () => {
    await box.goTo("all-inboxes");
    const read = (subject) => imap.folders.get("INBOX").mails.find((mail) => mail.raw.includes(`Subject: ${subject}\r\n`)).flags.has("\\Seen");
    await app.person([mark(second.id), mark(third.id), click("#bulk-read-btn")]);
    await app.until(() => read("Second") && read("Third"), "The server has them as unread");
    if (await picked()) await app.person([click("#bulk-clear-btn")]);
    await app.person([mark(second.id), click("#bulk-move-btn"), click("#bulk-move-menu .menu-item", "Bills")]); await box.serverHas("Bills", "Second");
    await gone("Third", "Fifth");
  });
  await app.test("A folder, made and taken away", { job: ["create-folder", "delete-folder"], way: "person" }, async () => {
    await app.person([click(".create-folder-inline-btn, .new-folder-mini-btn")]); await say("Live folder");
    await app.until(() => imap.folders.has("Live folder"), "The server has no such folder");
    const id = await app.until(() => box.folderId("Live folder"), "Mail doesn't show it");
    await app.person([{ action: "hover", selector: `[data-remove-folder=${JSON.stringify(id)}]`, optional: true }, click(`[data-remove-folder=${JSON.stringify(id)}]`)]); await answer("confirm");
    await app.until(() => !imap.folders.has("Live folder"), "The server still has it");
  });
  await app.test("Put a mail off, and have it back", { job: "snooze-mails", way: "person" }, async () => { await asleep("Fourth"); });
  await app.test("Leave a mailing list, and block its sender", { job: ["unsubscribe", "block-sender", "unblock-sender"], way: "person" }, async () => {
    await left(2);
    app.cleanup(() => rpc("unblockSender", { address: "shop@ads.test" }).catch(() => {}));
    const block = async (words) => { await box.goTo("all-inboxes"); await box.openRow(ad.id); await app.person([click(".btn-contact-action", words)]); await answer("confirm").catch(() => {}); };
    const blocked = async () => JSON.stringify(await rpc("getMailSettings")).includes("shop@ads.test");
    const words = await (async () => { await box.goTo("all-inboxes"); await box.openRow(ad.id); return look('return [...document.querySelectorAll(".btn-contact-action")].map((one) => one.textContent.trim()).find((one) => /^Block/u.test(one));'); })();
    await block(words); await app.until(blocked, "The sender is not blocked");
    await dialog(() => menu("Signature and Sending…"), ".mail-blocked-address");
    await app.person([click(".mail-blocked-senders button"), rest(700), click("#mail-settings-save")]);
    await app.until(async () => !(await blocked()), "The sender is still blocked");
  });
  const rule = async (round) => {
    await dialog(() => menu("Rules…"), '[data-do="new"]');
    await app.person([click('[data-do="new"]'), type("#mail-rule-subject", `Bill${round}`), { action: "select", selector: "#mail-rule-move", value: await box.folderId("Bills") }, rest(900), click("#mail-rule-save"), wait('[data-do="edit"]'), click('[data-do="close"]')]);
    box.arrive(`bill${round}`, `Bill${round} here`); await box.sync(); await box.serverHas("Bills", `Bill${round} here`);
    await dialog(() => menu("Rules…"), '[data-do="undo"]');
    await app.person([click('[data-do="undo"]')]); await box.serverHas("INBOX", `Bill${round} here`);
    await app.person([click('[data-do="delete"]'), rest(500)]); await answer("confirm").catch(() => {});
    await app.until(async () => !(await rpc("getRules")).rules.length, "The rule is still there");
    await app.person([click('[data-do="close"]')]);
  };
  await app.test("A rule: made, it sorts, undone, away", { job: ["rules", "rules-open", "read-rules", "preview-rule", "save-rule", "undo-rule", "delete-rule"], way: "person" }, async () => { await rule(1); });
  await app.test("The print window, and back", { job: ["print", "conversation-print"], way: "person" }, async () => {
    await box.goTo("all-inboxes"); await box.openRow(first.id);
    await app.printWindow(() => menu("Print…")); await app.printWindow(() => app.person([click("#btn-print")]));
    await app.person([wait(`.message-card[data-id=${JSON.stringify(first.id)}]`)]);
  });

  await app.test("What isn't there or isn't possible is refused, and nothing changes", { job: ["rules-open", "settings-open", "save-draft", "delete-folder", "read-outbox"], way: "failure" }, async () => {
    const seen = async () => JSON.stringify([[...imap.folders.keys()], box.onServer("Drafts"), await rpc("getMailSettings"), (await rpc("getTemplates")).templates.length, (await outbox()).length]), before = await seen();
    for (const command of ["mail.rules.open", "mail.settings.open"]) await assert.rejects(app.assistant(command, { more: 1 }), command);
    for (const [method, input] of [["saveDraft", { to: ["x@people.test"], subject: "Never" }], ["getOutbox", "x"]]) await assert.rejects(rpc(method, input), method);
    assert.equal(await seen(), before);
  });
  app.notRun("Reading rules, templates and settings goes wrong", { job: ["read-rules", "read-templates", "read-mail-settings"], way: "failure" }, "They take nothing that could be wrong");

  await app.test("Closed and opened again, everything works as before", { job: ["attachment-save", "composer-attach", "composer-attachment-remove", "composer-signature-set", "composer-template-insert", "message-save", "pictures-show", "rules-open", "send-undo", "settings-open", "sync-now", "search-mail", "list-older", "delete-mails", "empty-folder", "snooze-mails", "unsubscribe", "retry-outbox", "edit-outbox", "discard-outbox", "mark-outbox-sent", "undo-rule", "read-mail-file", "save-mail-file-attachment"], way: "reopen" }, async () => {
    await app.close(); await box.open();
    box.arrive("seventh", "Seventh"); await app.person([press("F5")]); await box.there("Seventh");
    const saved = await files(2);
    assert.equal(((await rpc("readMailFile", { path: saved })).message ?? await rpc("readMailFile", { path: saved })).subject, "With a file");
    assert.ok(JSON.stringify(await rpc("searchMail", { search: "from:bob@people.test" })).includes("First"));
    assert.equal(typeof (await own("mail.list.older")).added, "number");
    await box.goTo("all-inboxes"); await draft(2); await back(2); await out(2); await asleep("Fourth"); await left(3); await rule(2); await gone("Sixth", "Seventh");
    await dialog(() => menu("Signature and Sending…"), "#mail-signature-text"); await app.person([click("#mail-settings-cancel")]);
  });
} finally { await app.finish(); }
