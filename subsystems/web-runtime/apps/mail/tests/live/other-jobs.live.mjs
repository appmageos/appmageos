// Mail's other jobs, each done once the Assistant's way on a running system and checked on the mail server or in the store.
// The everyday ones are in everyday.live.mjs. Run: just test-apps-live --instance <n> --app org.appmage.Mail
import assert from "node:assert/strict";
import { chown, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { mailbox, textOf } from "../helpers/live-mailbox.js";

/** The jobs of tests/qualification.json that this script tries. */
export const JOBS = ["filter-all", "filter-starred", "filter-unread", "selection-all", "selection-clear", "settings", "sync", "theme-toggle", "rules", "print",
  "attachment-save", "composer-attach", "composer-attachment-remove", "composer-close", "composer-discard", "composer-read", "composer-recipients-set", "composer-sender-set", "composer-signature-set", "composer-template-insert", "composer-write",
  "conversation-print", "draft-open", "folder-open", "list-older", "message-save", "pictures-show", "rules-open", "selection-set", "send-undo", "settings-open", "sync-now", "view-set",
  "read-folders", "read-mails", "read-mail", "read-conversation", "search-mail", "save-draft", "flag-mails", "move-mails", "trash-mail", "delete-mails", "create-folder", "delete-folder", "empty-folder",
  "block-sender", "unblock-sender", "snooze-mails", "unsubscribe", "read-outbox", "retry-outbox", "edit-outbox", "discard-outbox", "mark-outbox-sent",
  "read-rules", "preview-rule", "save-rule", "delete-rule", "undo-rule", "read-templates", "save-template", "delete-template", "read-mail-settings", "set-mail-settings", "read-mail-file", "save-mail-file-attachment"];

export async function run() {
  const box = await mailbox();
  const { app, rpc, imap, smtp, accountId } = box;
  const done = (name, job, act) => app.test(name, { job, way: "assistant" }, act);
  const own = async (command, input) => { const answer = await app.assistant(command, input); return answer?.result ?? answer; };
  /** The menu entry with this id, as its present token in the open window's menu. */
  const menu = async (id) => {
    const surfaces = await app.cli(["ui", "surfaces"]);
    const { menus } = (surfaces.surfaces || surfaces).find((item) => item.controllerInstanceId === app.target.controllerInstanceId);
    const entry = menus.entries.find((item) => item.stableId === id);
    assert.ok(entry?.enabled, `The menu has no entry ${id} to choose`);
    // The menu only passes the choice on; what it did is checked by each job.
    await app.cli(["ui", "semantic", JSON.stringify(app.target), "command", "app.menu.invoke", "--value", JSON.stringify(entry.token)]);
  };
  const look = async (code) => (await app.person([{ action: "eval", code }]))[0];
  const saved = [];
  const mine = (file) => { const at = path.isAbsolute(file) ? file : path.join(box.home, file); if (!at.startsWith(`${box.home}/`)) throw new Error("Saved outside the home folder"); saved.push(at); return at; };
  app.cleanup(async () => { for (const file of saved) await rm(file, { force: true }); });
  const where = (answer) => mine(answer.path || answer.savedPath || answer.file);
  const outbox = async () => { const all = await rpc("getOutbox"); return Array.isArray(all) ? all : all.outbox || all.items; };
  const refused = async (subject) => {
    smtp.plan = { refuse: "nobody@people.test" };
    try { await rpc("sendMail", { accountId, to: ["nobody@people.test"], subject, bodyText: "x" }).catch(() => {}); } finally { smtp.plan = {}; }
    return app.until(async () => (await outbox()).find((i) => i.draft.subject === subject && i.status === "failed"), "It is not in the Outbox");
  };
  try {
    box.arrive("first", "First", { from: "Bob <bob@people.test>" });
    box.arrive("second", "Second", { from: "Ana <ana@people.test>" });
    box.arrive("ad", "Advert", { from: "Shop <shop@ads.test>", headers: "List-Unsubscribe: <mailto:leave@ads.test?subject=off>" });
    imap.put("INBOX", `Message-ID: <file@example.test>\nFrom: Cy <cy@people.test>\nTo: ${box.me}\nSubject: With a file\nMIME-Version: 1.0\nContent-Type: multipart/mixed; boundary=b1\n\n--b1\nContent-Type: text/plain\n\nSee the file\n--b1\nContent-Type: text/plain; name="notes.txt"\nContent-Disposition: attachment; filename="notes.txt"\nContent-Transfer-Encoding: base64\n\nTXkgbm90ZXM=\n--b1--`);
    imap.put("INBOX", `Message-ID: <pic@example.test>\nFrom: Shop <shop@ads.test>\nTo: ${box.me}\nSubject: With a picture\nContent-Type: text/html\n\n<p>Look</p><img src="https://127.0.0.1:9/x.png">`);
    await box.sync();
    const [first, second, advert, filed, picture] = await Promise.all(["First", "Second", "Advert", "With a file", "With a picture"].map((s) => box.there(s)));
    await app.test("Mail opens from the launcher", { job: "read-mails", way: "person" }, () => box.open());

    await done("The mails of the inbox are listed", "read-mails", async () => { const all = (await rpc("getMessages", { virtualFolder: "all-inboxes" })).map((m) => m.subject); for (const s of ["First", "Second", "With a file"]) assert.ok(all.includes(s)); });
    await done("A mail is read whole", "read-mail", async () => assert.match((await rpc("getMessage", { messageId: filed.id })).bodyText, /See the file/u));
    await done("A conversation is read whole", "read-conversation", async () => { const r = await rpc("getThread", { threadId: first.threadId }); assert.deepEqual((r.messages || r).map((m) => m.subject), ["First"]); });
    await done("The account and its folders are listed", "read-folders", async () => assert.ok(await box.folderId("Bills")));
    await done("A search finds one mail", "search-mail", async () => { const r = await rpc("searchMail", { search: "from:ana@people.test" }); assert.deepEqual((r.messages || r.results || r).filter((m) => m.accountId === box.accountId).map((m) => m.subject), ["Second"]); });
    await done("Checking for new mail brings a new one", "sync-now", async () => { box.arrive("third", "Third"); await own("mail.sync.now"); await box.there("Third"); });
    await done("The menu's check brings a new one", "sync", async () => { box.arrive("fourth", "Fourth"); await menu("mail.sync"); await box.there("Fourth"); });

    const filter = async () => (await own("mail.view.set", {})).filter;
    for (const wanted of ["unread", "starred", "all"]) await done(`The menu shows ${wanted} mails`, `filter-${wanted}`, async () => { await menu(`mail.filter.${wanted}`); await app.until(async () => (await filter()) === wanted, "Another filter is on"); });
    const picked = () => look('return document.querySelectorAll(".mail-item-card .mail-item-checkbox:checked").length;');
    await done("The menu selects every row", "selection-all", async () => { await menu("mail.selection.all"); await app.until(async () => (await picked()) > 1, "Nothing is selected"); });
    await done("The menu clears the selection", "selection-clear", async () => { await menu("mail.selection.clear"); await app.until(async () => (await picked()) === 0, "Something is still selected"); });
    await done("One mail is selected", "selection-set", async () => { await own("mail.selection.set", { messageIds: [first.id] }); assert.equal(await picked(), 1); await own("mail.selection.set", { rows: "none" }); assert.equal(await picked(), 0); });
    await done("The view changes and changes back", "view-set", async () => {
      const now = await own("mail.view.set", { filter: "unread", sidebar: "icons" });
      assert.deepEqual([now.filter, now.sidebar], ["unread", "icons"]);
      const back = await own("mail.view.set", { filter: "all", sidebar: "full" });
      assert.deepEqual([back.filter, back.sidebar], ["all", "full"]);
    });
    await done("The menu changes the background of a mail", "theme-toggle", async () => {
      const now = async () => (await own("mail.view.set", {})).background;
      const was = await now(); await menu("mail.theme.toggle"); assert.notEqual(await now(), was); await menu("mail.theme.toggle"); assert.equal(await now(), was);
    });
    await done("A folder is shown", "folder-open", async () => { await own("mail.folder.open", { folder: "sent" }); await app.person([{ action: "wait", selector: '.nav-item.active[data-folder="sent"]', state: "visible" }]); await own("mail.folder.open", { folder: "all-inboxes" }); });
    await done("Asking for older mail ends with an answer", "list-older", async () => assert.equal(typeof (await own("mail.list.older")).added, "number"));

    await done("A file of a mail is saved whole", "attachment-save", async () => assert.equal(await readFile(where(await own("mail.attachment.save", { messageId: filed.id, index: 0 })), "utf8"), "My notes"));
    let eml;
    await done("The open mail is saved as a file", "message-save", async () => { await own("mail.message.open", { messageId: filed.id }); eml = where(await own("mail.message.save")); assert.match(await readFile(eml, "utf8"), /With a file/u); });
    await done("A saved mail is read", "read-mail-file", async () => { const r = await rpc("readMailFile", { path: eml }); assert.equal((r.message || r.mail || r).subject, "With a file"); });
    await done("A file inside a saved mail is saved", "save-mail-file-attachment", async () => assert.equal(await readFile(where(await rpc("saveMailFileAttachment", { path: eml, index: 0 })), "utf8"), "My notes"));
    await done("Pictures are held back until they are asked for", "pictures-show", async () => {
      await own("mail.message.open", { messageId: picture.id });
      await app.person([{ action: "wait", selector: "#btn-load-images-once", state: "visible" }]);
      await own("mail.pictures.show", {});
      await app.person([{ action: "wait", selector: "#btn-load-images-once", state: "absent" }]);
    });

    const settings = await rpc("getMailSettings");
    app.cleanup(() => rpc("setMailSettings", { undoSeconds: settings.undoSeconds }));
    await done("A signature and the time to undo are kept", "set-mail-settings", async () => { await rpc("setMailSettings", { accountId, signature: "Live signature", moreSignatures: [{ name: "Short", text: "L." }], undoSeconds: 30 }); assert.equal((await rpc("getMailSettings")).undoSeconds, 30); });
    await done("The settings are read", "read-mail-settings", async () => assert.equal((await rpc("getMailSettings")).signatures[accountId], "Live signature"));
    let template;
    await done("A template is saved", "save-template", async () => { await rpc("saveTemplate", { name: "Live template", subject: "From a template", bodyText: "Template text" }); template = (await rpc("getTemplates")).templates.find((t) => t.name === "Live template"); assert.ok(template); app.cleanup(() => rpc("deleteTemplate", { id: template.id }).catch(() => {})); });
    await done("The templates are read", "read-templates", async () => assert.match(template.bodyHtml, /Template text/u));

    const note = path.join(box.home, `appmage-live-mail-${process.pid}.txt`), name = path.basename(note);
    await writeFile(note, "Attached text"); await chown(note, box.uid, box.gid); saved.push(note);
    await done("The people of a draft are set", "composer-recipients-set", async () => { await own("mail.compose.open", {}); assert.deepEqual((await own("mail.composer.recipients.set", { to: ["dee@people.test"], cc: ["cy@people.test"] })).cc, ["cy@people.test"]); });
    await done("The text of a draft is written", "composer-write", async () => { await own("mail.composer.write", { subject: "Live draft", body: "**Bold** words", format: "markdown" }); assert.match((await own("mail.composer.read")).bodyHtml, /<strong>Bold<\/strong>/u); });
    await done("The draft is read", "composer-read", async () => { const d = await own("mail.composer.read"); assert.deepEqual([d.to, d.subject], [["dee@people.test"], "Live draft"]); assert.match(d.body, /Bold words[\s\S]*Live signature/u); });
    await done("A template goes into the draft", "composer-template-insert", async () => { const { subject } = await own("mail.composer.template.insert", { templateId: template.id }), d = await own("mail.composer.read"); assert.equal(subject, d.subject); assert.match(d.body, /Template text/u); assert.equal(d.subject, "Live draft"); });
    await done("Another signature is used", "composer-signature-set", async () => { await own("mail.composer.signature.set", { name: "Short" }); const { body } = await own("mail.composer.read"); assert.match(body, /L\./u); assert.doesNotMatch(body, /Live signature/u); });
    await done("The sender is chosen; an unknown account is refused", "composer-sender-set", async () => { assert.equal((await own("mail.composer.sender.set", { accountId })).accountId, accountId); await assert.rejects(app.assistant("mail.composer.sender.set", { accountId: "none" })); });
    const files = async () => (await own("mail.composer.read")).attachments.map((a) => a.filename);
    await done("A file is attached", "composer-attach", async () => { await own("mail.composer.attach", { path: note }); assert.deepEqual(await files(), [name]); });
    await done("The file is taken off", "composer-attachment-remove", async () => { await own("mail.composer.attachment.remove", { filename: name }); assert.deepEqual(await files(), []); });
    await done("The composer closes and the draft is kept", "composer-close", async () => { await own("mail.composer.close"); await box.composerClosed(); await box.there("Live draft", "drafts"); });
    await done("The draft is opened again", "draft-open", async () => { await own("mail.draft.open", { messageId: (await box.there("Live draft", "drafts")).id }); assert.equal((await own("mail.composer.read")).subject, "Live draft"); });
    await done("The draft is discarded into Trash", "composer-discard", async () => { await own("mail.composer.discard"); await box.composerClosed(); await box.gone("Live draft", "drafts"); await box.there("Live draft", "trash"); });
    await done("A draft is saved without the window", "save-draft", async () => { await rpc("saveDraft", { accountId, to: ["dee@people.test"], subject: "Quiet draft", bodyText: "x" }); await box.there("Quiet draft", "drafts"); });
    await done("Undo after Send brings the mail back and nothing arrives", "send-undo", async () => {
      const sent = smtp.taken.length;
      await own("mail.compose.open", {}); await own("mail.composer.recipients.set", { to: ["dee@people.test"] }); await own("mail.composer.write", { subject: "Taken back", body: "x" });
      await app.person([{ action: "click", selector: "#btn-send-mail" }]); await box.composerClosed();
      await own("mail.send.undo"); await app.person([{ action: "wait", selector: "#composer-editor", state: "visible" }]);
      assert.equal(smtp.taken.length, sent); await own("mail.composer.discard"); await box.composerClosed();
    });

    const closeDialog = () => app.person([{ action: "key", selector: "body", key: "Escape" }, { action: "sleep", ms: 300 }]);
    const dialog = (title) => app.until(() => look(`return [...document.querySelectorAll('[role="dialog"]')].some((d) => d.getClientRects().length && d.textContent.includes(${JSON.stringify(title)}));`), `"${title}" is not shown`);
    for (const [job, open, title] of [["settings-open", () => own("mail.settings.open"), "Signature"], ["settings", () => menu("mail.settings"), "Signature"], ["rules-open", () => own("mail.rules.open"), "Rules"], ["rules", () => menu("mail.rules"), "Rules"]]) await done(`${title} opens (${job})`, job, async () => { await open(); await dialog(title); await closeDialog(); });

    const read = (subject) => imap.folders.get("INBOX").mails.find((m) => m.raw.includes(`Subject: ${subject}\r\n`)).flags.has("\\Seen");
    await done("Several mails are marked read", "flag-mails", async () => { await rpc("batchSetFlags", { messageIds: [first.id, second.id], flags: { unread: false } }); await app.until(() => read("First") && read("Second"), "The server has them as unread"); });
    await done("A mail is moved to a folder", "move-mails", async () => { await rpc("moveMessages", { messageIds: [first.id], targetFolderId: await box.folderId("Bills") }); await box.serverHas("Bills", "First"); await box.gone("First"); });
    await done("One mail goes to Trash", "trash-mail", async () => { await rpc("deleteMessage", { messageId: second.id }); await box.serverHas("Trash", "Second"); await box.gone("Second"); });
    await done("A mail is deleted for good, on the server too", "delete-mails", async () => { const m = await box.there("Second", "trash"); assert.equal((await rpc("batchDeleteMessages", { messageIds: [m.id], permanent: true })).success, true); assert.ok(!box.onServer("Trash").includes("Second")); await box.gone("Second", "trash"); });
    await done("Trash is emptied, on the server too", "empty-folder", async () => { await rpc("deleteMessage", { messageId: (await box.there("Third")).id }); await box.serverHas("Trash", "Third"); await rpc("emptyFolder", { folder: "trash", accountId }); await app.until(() => box.onServer("Trash").length === 0, "The server's Trash isn't empty"); });
    await done("A folder is made on the server", "create-folder", async () => { await rpc("createFolder", { accountId, name: "Live folder" }); assert.ok(imap.folders.has("Live folder")); });
    await done("The folder is deleted on the server", "delete-folder", async () => { await rpc("deleteFolder", { folderId: await box.folderId("Live folder") }); assert.ok(!imap.folders.has("Live folder")); });
    await done("A mail is snoozed and comes back", "snooze-mails", async () => { const { id } = await box.there("Fourth"); await rpc("snoozeMails", { messageIds: [id], until: new Date(Date.now() + 3_600_000).toISOString() }); await box.gone("Fourth"); await box.there("Fourth", "snoozed"); await rpc("snoozeMails", { messageIds: [id], until: null }); await box.there("Fourth"); });
    await done("Leaving a mailing list sends one mail to its address", "unsubscribe", async () => {
      const { unsubscribe } = await rpc("getMessage", { messageId: advert.id }), address = /mailto:[^"\s>]+|leave@ads\.test/u.exec(JSON.stringify(unsubscribe || ""))?.[0];
      assert.ok(address, "The mail doesn't say how to leave the list");
      await rpc("unsubscribe", { messageId: advert.id, address });
      await app.until(() => smtp.taken.some((m) => m.to.includes("leave@ads.test")), "Nothing was sent to the list");
    });
    await done("New mails of a blocked sender go to Spam", "block-sender", async () => { await rpc("blockSender", { address: "shop@ads.test" }); app.cleanup(() => rpc("unblockSender", { address: "shop@ads.test" }).catch(() => {})); box.arrive("ad2", "Advert again", { from: "Shop <shop@ads.test>" }); await box.sync(); await box.there("Advert again", "spam"); });
    await done("Unblocked, they stay in the inbox", "unblock-sender", async () => { await rpc("unblockSender", { address: "shop@ads.test" }); box.arrive("ad3", "Advert once more", { from: "Shop <shop@ads.test>" }); await box.sync(); await box.there("Advert once more"); });

    const match = { subject: "Bill" };
    await done("A rule shows what it would change", "preview-rule", async () => { box.arrive("bill", "Bill 1"); await box.sync(); await box.there("Bill 1"); assert.match(JSON.stringify(await rpc("previewRule", { match })), /Bill 1/u); });
    let ruleId;
    await done("A rule is saved and moves a new mail", "save-rule", async () => {
      await rpc("saveRule", { name: "Live rule", match, move: await box.folderId("Bills"), read: true, on: true });
      ruleId = (await rpc("getRules")).rules.find((r) => r.name === "Live rule").id;
      app.cleanup(() => rpc("deleteRule", { id: ruleId }).catch(() => {}));
      box.arrive("bill2", "Bill 2"); await box.sync(); await box.serverHas("Bills", "Bill 2");
    });
    await done("The rules and what they did are read", "read-rules", async () => { const r = await rpc("getRules"); assert.ok(r.rules.some((x) => x.id === ruleId)); assert.ok(r.done.length); });
    await done("What a rule did is undone", "undo-rule", async () => { await rpc("undoRule", { id: (await rpc("getRules")).done[0].id }); await box.serverHas("INBOX", "Bill 2"); });
    await done("The rule is deleted", "delete-rule", async () => { await rpc("deleteRule", { id: ruleId }); assert.ok(!(await rpc("getRules")).rules.some((x) => x.id === ruleId)); });

    let item;
    await done("A mail that did not go is in the Outbox with its reason", "read-outbox", async () => { item = await refused("Refused 1"); assert.ok(item.reason.text); });
    await done("It is sent again and arrives", "retry-outbox", async () => { await rpc("retryOutbox", { id: item.id }); await app.until(() => smtp.taken.some((m) => textOf(m.raw).includes("Subject: Refused 1")), "It did not arrive"); });
    await done("A mail in the Outbox becomes a draft again", "edit-outbox", async () => { await rpc("editOutbox", { id: (await refused("Refused 2")).id }); await box.there("Refused 2", "drafts"); });
    await done("A mail in the Outbox is dropped and never sent", "discard-outbox", async () => { const { id } = await refused("Refused 3"); await rpc("discardOutbox", { id }); await rpc("retryOutbox"); assert.ok(!smtp.taken.some((m) => m.raw.includes("Subject: Refused 3"))); });
    await done("A mail that may have arrived is marked as sent", "mark-outbox-sent", async () => {
      smtp.plan = { dropAfterTaking: true };
      try { await rpc("sendMail", { accountId, to: ["dee@people.test"], subject: "Uncertain", bodyText: "x" }).catch(() => {}); } finally { smtp.plan = {}; }
      const unsure = await app.until(async () => (await outbox()).find((i) => i.draft.subject === "Uncertain" && i.status === "uncertain"), "It is not shown as uncertain");
      await rpc("markOutboxSent", { id: unsure.id }); await box.there("Uncertain", "sent"); assert.ok(!(await outbox()).some((i) => i.id === unsure.id));
    });
    await done("The template is deleted", "delete-template", async () => { await rpc("deleteTemplate", { id: template.id }); assert.ok(!(await rpc("getTemplates")).templates.some((t) => t.id === template.id)); });
    for (const job of ["print", "conversation-print"]) app.notRun("The print window opens for the open conversation", { job, way: "assistant" }, "The print window belongs to the system: a script can't look into it or close it");
  } finally { await app.finish(); }
}

if (/^\d+$/u.test(process.argv[2] || "")) await run();
