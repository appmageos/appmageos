// Mail, what a person does every day: read, answer, write, keep a draft, search, star, delete and take back.
// Each job also the Assistant's way, with one failure, and checked on the mail server or in the store, not in the window.
// Run: just test-apps-live --instance <n> --app org.appmage.Mail   (needs a computer without a mail account)
import assert from "node:assert/strict";
import { mailbox, textOf } from "../helpers/live-mailbox.js";

/** The jobs of tests/qualification.json that this script tries, each in four ways. */
export const JOBS = ["message-open", "reply-open", "send-mail", "compose-open", "search-set", "flag-mail", "trash-conversation", "restore-mails"];

export async function run() {
  const box = await mailbox();
  const { app, rpc, imap, smtp } = box;
  const HEAD = "#composer-subject-input";
  const write = (to, subject, body) => app.person([
    { action: "wait", selector: "#composer-editor [contenteditable]", state: "visible" },
    { action: "type", selector: "#to-input", value: to }, { action: "key", selector: "#to-input", key: "Enter" },
    { action: "type", selector: HEAD, value: subject },
    { action: "type", selector: "#composer-editor [contenteditable]", append: "start", value: body },
  ]);
  const compose = () => app.person([{ action: "key", selector: "body", key: "c" }, { action: "wait", selector: "#composer-editor [contenteditable]", state: "visible" }]);
  const taken = (subject) => app.until(() => smtp.taken.find((m) => textOf(m.raw).includes(`Subject: ${subject}`)), `"${subject}" did not reach the mail server`, 40_000);
  const outside = async (command, input, code) => { await assert.rejects(app.assistant(command, input), (error) => { if (code) assert.equal(error.code, code); return true; }); };
  try {
    box.arrive("lunch", "Lunch on Friday", { from: "Bob <bob@people.test>", text: "Shall we meet at noon?" });
    box.arrive("invoice", "Invoice 7", { from: "Ana <ana@people.test>", text: "The invoice is attached." });
    box.arrive("trip", "Trip photos", { from: "Cy <cy@people.test>", text: "From the lake." });
    await box.sync();
    const [lunch, invoice, trip] = await Promise.all(["Lunch on Friday", "Invoice 7", "Trip photos"].map((s) => box.there(s)));
    const readOnServer = (subject) => imap.folders.get("INBOX").mails.find((m) => m.raw.includes(`Subject: ${subject}`)).flags.has("\\Seen");

    await app.test("A click opens a mail and marks it read, on the server too", { job: "message-open", way: "person" }, async () => {
      await box.open(); await box.openRow(lunch.id);
      await app.until(() => readOnServer("Lunch on Friday"), "The server still has it as unread");
    });
    await app.test("The Assistant opens a mail with the same result", { job: "message-open", way: "assistant" }, async () => {
      await app.assistant("mail.message.open", { messageId: invoice.id });
      await app.person([{ action: "wait", selector: `.message-card[data-id=${JSON.stringify(invoice.id)}]`, state: "visible" }]);
      await app.until(() => readOnServer("Invoice 7"), "The server still has it as unread");
    });
    await app.test("A mail that is gone is not opened, and the open one stays", { job: "message-open", way: "failure" }, async () => {
      await outside("mail.message.open", { messageId: "no-such-mail" }, "CONTROL_NOT_ACTIONABLE");
      await app.person([{ action: "wait", selector: `.message-card[data-id=${JSON.stringify(invoice.id)}]`, state: "visible" }]);
    });

    await app.test("Reply, write and Send: the answer arrives with the thread's marks", { job: "reply-open", way: "person" }, async () => {
      await box.openRow(lunch.id);
      await app.person([{ action: "click", selector: "#btn-top-reply" }, { action: "wait", selector: "#composer-editor [contenteditable]", state: "visible" },
        { action: "type", selector: "#composer-editor [contenteditable]", append: "start", value: "Noon is fine" },
        { action: "click", selector: "#btn-send-mail" }]);
      const mail = await taken("Re: Lunch on Friday");
      assert.deepEqual(mail.to, ["bob@people.test"]);
      assert.match(mail.raw, /^In-Reply-To: <lunch@example\.test>$/mu);
      assert.match(textOf(mail.raw), /Noon is fine[\s\S]*Shall we meet at noon/u);
    });
    await app.test("The Assistant's reply to all has the same people, subject and quote, and sends nothing", { job: "reply-open", way: "assistant" }, async () => {
      const sent = smtp.taken.length;
      await app.assistant("mail.reply.open", { messageId: invoice.id, type: "reply", body: "Thank you" });
      const { result: draft = null, ...bare } = await app.assistant("mail.composer.read");
      const now = draft || bare;
      assert.deepEqual([now.to, now.subject], [["ana@people.test"], "Re: Invoice 7"]);
      assert.match(now.body, /^Thank you[\s\S]*The invoice is attached/u);
      assert.equal(smtp.taken.length, sent);
      await app.assistant("mail.composer.discard"); await box.composerClosed();
    });
    await app.test("An answer to a mail that is gone opens no composer", { job: "reply-open", way: "failure" }, async () => {
      await outside("mail.reply.open", { messageId: "no-such-mail" }, "CONTROL_NOT_ACTIONABLE");
      await box.composerClosed();
    });

    await app.test("A new mail that is closed is kept in Drafts", { job: "compose-open", way: "person" }, async () => {
      await compose(); await write("dee@people.test", "Half written", "To be continued");
      await app.person([{ action: "click", selector: "#btn-close-composer" }]); await box.composerClosed();
      const draft = await rpc("getMessage", { messageId: (await box.there("Half written", "drafts")).id });
      assert.match(draft.bodyText || draft.bodyHtml, /To be continued/u);
      assert.deepEqual(draft.to.map((p) => p.address), ["dee@people.test"]);
    });
    await app.test("The Assistant opens an empty composer; what it writes is kept too", { job: "compose-open", way: "assistant" }, async () => {
      await app.assistant("mail.compose.open");
      await app.assistant("mail.composer.recipients.set", { to: ["eve@people.test"] });
      await app.assistant("mail.composer.write", { subject: "By the Assistant", body: "First line" });
      await app.assistant("mail.composer.close"); await box.composerClosed();
      assert.deepEqual((await rpc("getMessage", { messageId: (await box.there("By the Assistant", "drafts")).id })).to.map((p) => p.address), ["eve@people.test"]);
    });
    await app.test("A second new mail doesn't replace the open one", { job: "compose-open", way: "failure" }, async () => {
      await compose(); await write("dee@people.test", "Still open", "Text");
      await outside("mail.compose.open", {});
      await app.assistant("mail.composer.close"); await box.there("Still open", "drafts");
    });

    await app.test("A person writes and sends a mail", { job: "send-mail", way: "person" }, async () => {
      await compose(); await write("dee@people.test", "Hello Dee", "See you soon");
      await app.person([{ action: "click", selector: "#btn-send-mail" }]);
      assert.deepEqual((await taken("Hello Dee")).to, ["dee@people.test"]);
      await box.there("Hello Dee", "sent");
    });
    await app.test("A mail the Assistant sends arrives the same way", { job: "send-mail", way: "assistant" }, async () => {
      const res = await rpc("sendMail", { accountId: box.accountId, to: ["dee@people.test"], subject: "Hello again", bodyText: "Once more" });
      assert.equal(res.success, true);
      assert.deepEqual((await taken("Hello again")).to, ["dee@people.test"]);
      await box.there("Hello again", "sent");
    });
    await app.test("A mail the server refuses is not in Sent, and waits in the Outbox with the reason", { job: "send-mail", way: "failure" }, async () => {
      smtp.plan = { refuse: "nobody@people.test" };
      try {
        await rpc("sendMail", { accountId: box.accountId, to: ["nobody@people.test"], subject: "To nobody", bodyText: "x" }).catch(() => {});
        const [item] = await app.until(async () => { const { outbox, items } = await rpc("getOutbox").then((r) => Array.isArray(r) ? { items: r } : r); const all = (outbox || items || []).filter((i) => i.draft.subject === "To nobody" && i.status === "failed"); return all.length && all; }, "It is not in the Outbox");
        assert.ok(item.reason.text);
        assert.equal(await box.find("To nobody", "sent"), null);
        await rpc("discardOutbox", { id: item.id });
      } finally { smtp.plan = {}; }
    });

    const shown = async () => (await app.person([{ action: "eval", code: 'return [...document.querySelectorAll(".mail-item-card[data-id]")].map((r) => r.dataset.id);' }]))[0];
    await app.test("Search finds the mail by a word of its text", { job: "search-set", way: "person" }, async () => {
      await box.goTo("all-inboxes");
      await app.person([{ action: "key", selector: "body", key: "/" }, { action: "type", selector: "input:focus", value: "lake" }, { action: "key", selector: "input:focus", key: "Enter" }]);
      await app.until(async () => JSON.stringify(await shown()) === JSON.stringify([trip.id]), "The list doesn't show exactly the mail about the lake");
    });
    await app.test("The Assistant's search shows the same", { job: "search-set", way: "assistant" }, async () => {
      await app.assistant("mail.search.set", { query: "subject:invoice" });
      await app.until(async () => { const ids = await shown(); return ids.length === 1 && ids[0] === invoice.id; }, "The list doesn't show exactly the invoice");
    });
    await app.test("A search without a hit shows none, and clearing it brings the list back", { job: "search-set", way: "failure" }, async () => {
      await app.assistant("mail.search.set", { query: "zebracrossing" });
      await app.until(async () => (await shown()).length === 0, "Something is shown");
      await app.assistant("mail.search.set", { query: "" });
      await app.until(async () => (await shown()).includes(lunch.id), "The list did not come back");
    });

    const starred = (subject) => imap.folders.get("INBOX").mails.find((m) => m.raw.includes(`Subject: ${subject}`)).flags.has("\\Flagged");
    await app.test("The star of a mail reaches the server", { job: "flag-mail", way: "person" }, async () => {
      await box.openRow(trip.id); await app.person([{ action: "click", selector: "#btn-star" }]);
      await app.until(() => starred("Trip photos"), "The server has no star");
    });
    await app.test("The Assistant's star does the same", { job: "flag-mail", way: "assistant" }, async () => {
      await rpc("setFlags", { messageId: invoice.id, flags: { starred: true } });
      await app.until(() => starred("Invoice 7"), "The server has no star");
      assert.equal((await rpc("getMessage", { messageId: invoice.id })).flags.starred, true);
    });
    await app.test("A star the server refuses doesn't stay", { job: "flag-mail", way: "failure" }, async () => {
      imap.plan.readOnly = "INBOX";
      try {
        await rpc("setFlags", { messageId: lunch.id, flags: { starred: true } }).catch(() => {});
        await app.until(async () => (await rpc("getMessage", { messageId: lunch.id })).flags.starred !== true, "Mail shows a star that the server doesn't have");
      } finally { imap.plan.readOnly = null; }
    });

    await app.test("Delete moves the conversation to Trash, here and on the server", { job: "trash-conversation", way: "person" }, async () => {
      await box.openRow(trip.id); await app.person([{ action: "click", selector: "#btn-trash" }]);
      await box.serverHas("Trash", "Trip photos"); await box.there("Trip photos", "trash"); await box.gone("Trip photos");
    });
    await app.test("Restore brings it back to the inbox", { job: "restore-mails", way: "person" }, async () => {
      await box.goTo("trash"); await box.openRow((await box.there("Trip photos", "trash")).id);
      await app.person([{ action: "click", selector: "#btn-restore-trash" }]);
      await box.serverHas("INBOX", "Trip photos"); await box.there("Trip photos");
    });
    await app.test("The Assistant's delete does the same", { job: "trash-conversation", way: "assistant" }, async () => {
      await rpc("deleteThread", { threadId: (await box.there("Trip photos")).threadId });
      await box.serverHas("Trash", "Trip photos"); await box.gone("Trip photos");
    });
    await app.test("The Assistant restores it too", { job: "restore-mails", way: "assistant" }, async () => {
      await rpc("restoreMessages", { messageIds: [(await box.there("Trip photos", "trash")).id] });
      await box.serverHas("INBOX", "Trip photos"); await box.there("Trip photos");
    });
    await app.test("Delete Permanently asks; Cancel keeps the mail in Trash, on the server too", { job: "trash-conversation", way: "failure" }, async () => {
      await rpc("deleteThread", { threadId: (await box.there("Trip photos")).threadId });
      await box.goTo("trash"); await box.openRow((await box.there("Trip photos", "trash")).id);
      await app.person([{ action: "click", selector: "#btn-trash-permanent" }]);
      await app.overlay([{ action: "wait", selector: '.oud-actions [data-action="cancel"]', state: "visible" }, { action: "click", selector: '.oud-actions [data-action="cancel"]' }]);
      await app.person([{ action: "sleep", ms: 1000 }]);
      assert.ok(await box.find("Trip photos", "trash")); assert.ok(box.onServer("Trash").includes("Trip photos"));
    });
    await app.test("A mail that is not in Trash is not restored from it", { job: "restore-mails", way: "failure" }, async () => {
      const inbox = box.onServer("INBOX").length;
      await rpc("restoreMessages", { messageIds: ["no-such-mail"] }).then((r) => assert.notEqual(r?.success, true), () => {});
      assert.equal(box.onServer("INBOX").length, inbox);
    });

    await app.test("After closing and opening again all of it is still so", { job: JOBS, way: "reopen" }, async () => {
      await rpc("restoreMessages", { messageIds: [(await box.there("Trip photos", "trash")).id] });
      await app.close(); await box.open();
      await box.goTo("drafts"); await app.person([{ action: "wait", selector: box.row((await box.there("Half written", "drafts")).id), state: "visible" }]);
      await box.goTo("sent"); await app.person([{ action: "wait", selector: box.row((await box.there("Hello Dee", "sent")).id), state: "visible" }]);
      await box.goTo("all-inboxes"); await box.openRow((await box.there("Trip photos")).id);
      await app.person([{ action: "click", selector: "#btn-top-reply" }, { action: "wait", selector: "#composer-editor [contenteditable]", state: "visible" }]);
      await app.assistant("mail.composer.discard"); await box.composerClosed();
      await app.assistant("mail.search.set", { query: "lake" });
      await app.until(async () => (await shown()).length === 1, "Search doesn't find it any more");
      assert.equal((await rpc("getMessage", { messageId: invoice.id })).flags.starred, true);
    });

    // Last, because the account goes.
    await app.test("A star the busy server was never told is named before the account is removed, and never told afterwards; the mails stay", { job: "flag-mail", way: "failure" }, async () => {
      const remove = (more) => app.rpc("AccountRpc.removeAccount", { accountId: box.accountId, ...more });
      imap.plan.refuse = { "UID STORE": "[UNAVAILABLE] busy" };
      try {
        await rpc("setFlags", { messageId: lunch.id, flags: { starred: true } });
        assert.deepEqual((await app.rpc("AccountRpc.accountRemoval", { accountId: box.accountId })).unsent, { count: 1, apps: { Mail: 1 }, unknown: [] });
        await assert.rejects(remove({}), (error) => { assert.match(`${error.code} ${error.message}`, /UNSENT_CHANGES|never sent/u); return true; });
        await remove({ loseUnsent: 1 });
      } finally { imap.plan.refuse = null; }
      const asked = imap.commands.length; // the server takes changes again
      await app.person([{ action: "sleep", ms: 3000 }]);
      assert.deepEqual([starred("Lunch on Friday"), imap.commands.slice(asked).filter((line) => /^UID (?:STORE|MOVE|COPY)/iu.test(line))], [false, []]);
      assert.equal((await rpc("getMessage", { messageId: lunch.id })).subject, "Lunch on Friday");
    });
  } finally { await app.finish(); }
}

if (/^\d+$/u.test(process.argv[2] || "")) await run();
