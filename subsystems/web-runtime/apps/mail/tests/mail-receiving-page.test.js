// The Mail window while mail arrives (docs/usage.md R1, R6-R10, M7, M8, S3): what a person sees and keeps.
import test from "node:test";
import assert from "node:assert/strict";
import { MailStateStore } from "../src/client/MailStateStore.js";
import { MailMessageList } from "../src/client/components/MailMessageList.js";
import { MailDetailPane } from "../src/client/components/MailDetailPane.js";
import { OsMailApp } from "../src/client/components/OsMailApp.js";
import { ScreenElement } from "./helpers/composer-screen.js";

const mail = (id, more = {}) => ({ id, threadId: `t-${id}`, accountId: "acc_1", subject: `Mail ${id}`, date: "2026-12-20T10:00:00Z", flags: {}, from: { name: "Ada", address: "ada@example.test" }, to: [], bodyText: "Hi", bodyHtml: "", attachments: [], ...more });
const settle = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

/** A window on a server that answers from `server` ({ "getMessages": (args) => … }). */
function openWindow(server = {}) {
  const listeners = new Map(), calls = [];
  const page = { calls, asked: (name) => calls.filter(([m]) => m === `MailRpc.${name}`).map(([, a]) => a) };
  const answers = { getInboxes: () => ({ unified: {}, accounts: [{ accountId: "acc_1", accountLabel: "Home", email: "me@example.test" }] }), getMessages: () => [], getThread: ({ threadId }) => (page.store?.getState().messages || []).filter((m) => m.threadId === threadId), getOutbox: () => [], ...server };
  page.store = new MailStateStore({
    socket: { on: (name, fn) => listeners.set(name, fn), off() {} },
    rpc: async (method, args = {}) => { calls.push([method, args]); const answer = answers[method.split(".")[1]]; if (!answer) throw new Error(`no ${method}`); return answer(args); }
  });
  page.hears = async (event, payload) => { await listeners.get(event)?.(payload); await settle(); };
  page.changed = async (payload) => { await listeners.get("mail-changed")(payload); await settle(); };
  return page;
}

/** The real list and reading pane on the stand-in page. */
async function withScreen(page, run) {
  const before = { translationManager: globalThis.translationManager, document: globalThis.document, window: globalThis.window, localStorage: globalThis.localStorage, requestAnimationFrame: globalThis.requestAnimationFrame };
  const kept = new Map();
  globalThis.translationManager = { t: (key, values = {}) => key.replace(/\{(\w+)\}/gu, (_, name) => values[name] ?? "") };
  globalThis.document = { createElement: (name) => new ScreenElement(name), addEventListener() {}, body: new ScreenElement("body") };
  globalThis.window = globalThis.window || globalThis;
  globalThis.localStorage = { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, v) };
  globalThis.requestAnimationFrame = (fn) => fn();
  const views = [];
  try {
    page.list = new MailMessageList(page.store); page.pane = new MailDetailPane(page.store);
    views.push(page.list, page.pane);
    for (const view of views) view.render(page.store.getState());
    await run(page.list.container, page.pane.container);
  } finally { for (const view of views) view.unsubscribe?.(); page.store.destroy(); Object.assign(globalThis, before); }
}

test("R10: new mail comes into the list; the open mail, its place and the list's length stay", async () => {
  let rows = Array.from({ length: 200 }, (_, i) => mail(`m${i}`));
  const page = openWindow({ getMessages: ({ limit, offset = 0 }) => rows.slice(offset, offset + limit) });
  await withScreen(page, async (_list, pane) => {
    await page.store.loadInitialData();
    await page.store.loadMoreMessages();
    assert.equal(page.store.getState().messages.length, 200);
    await page.store.selectMessage("m199");
    const area = pane.querySelector(".mail-detail-scroll-area");
    area.scrollTop = 340;
    rows = [mail("new"), ...rows.slice(0, 199)]; // the open one is past the end of the list now
    await page.changed({ action: "sync", accountId: "acc_1", count: 1 });
    const state = page.store.getState();
    assert.deepEqual([state.messages[0].id, state.messages.length, state.selectedMessageId], ["new", 200, "m199"]);
    assert.equal(pane.querySelector(".mail-detail-scroll-area"), area, "the open mail was not drawn again");
    assert.equal(area.scrollTop, 340);
    await page.store.setFlags("m199", { starred: true });
    assert.equal(pane.querySelector(".mail-detail-scroll-area"), area, "a star is not a reason either");
  });
});

test("R10: a new answer in the open conversation shows in it", async () => {
  let rows = [mail("a", { threadId: "t" }), mail("b")], thread = [mail("a", { threadId: "t" })];
  const page = openWindow({ getMessages: () => rows, getThread: () => thread });
  await withScreen(page, async (_list, pane) => {
    await page.store.loadInitialData();
    pane.querySelector(".mail-detail-scroll-area").scrollTop = 50;
    rows = [mail("a2", { threadId: "t" }), mail("b")]; thread = [...thread, mail("a2", { threadId: "t", bodyText: "The answer" })];
    await page.changed({ action: "sync" });
    assert.equal(page.store.getState().selectedMessageId, "a2");
    assert.match(pane.innerHTML, /The answer/u);
    assert.equal(pane.querySelector(".mail-detail-scroll-area").scrollTop, 50);
  });
});

test("an account added or removed in Settings shows in the open window at once", async () => {
  let accounts = [];
  const page = openWindow({ getInboxes: () => ({ unified: {}, accounts }) });
  await page.store.loadInitialData();
  accounts = [{ accountId: "acc_1", accountLabel: "Home" }];
  await page.hears("online-accounts-changed", { action: "added" }); // the name UserAccountService sends
  assert.equal(page.store.getState().accounts.length, 1);
  page.store.destroy();
});

test("R9: an inbox that was never checked is not called empty; after the first check it is", async () => {
  let lastSyncAt = null, offline = false;
  const page = openWindow({ getInboxes: () => ({ unified: {}, offline, accounts: [{ accountId: "acc_1", accountLabel: "Home", lastSyncAt, problem: null }] }), getMessages: () => [] });
  await withScreen(page, async (list) => {
    await page.store.loadInitialData();
    const shown = () => list.querySelector("#messages-scroll-area").innerHTML;
    assert.match(shown(), /for the first time/u);
    assert.doesNotMatch(shown(), /Inbox is empty/u);
    offline = true;
    await page.changed({ action: "status" });
    assert.match(shown(), /You(?:'|&#39;)re offline/u);
    assert.doesNotMatch(shown(), /for the first time|Getting your mail/u);
    offline = false; lastSyncAt = "2026-12-20T10:00:00Z";
    await page.changed({ action: "sync" });
    assert.match(shown(), /Inbox is empty/u);
  });
});

test("R9: a list that could not be loaded says so and is not an empty folder; an account's problem is said with the last check", async () => {
  let fail = true;
  const page = openWindow({
    getInboxes: () => ({ unified: {}, accounts: [{ accountId: "acc_1", accountLabel: "<b>Home</b>", lastSyncAt: "2026-12-20T10:00:00Z", waitingChanges: 2, problem: { code: "SIGN_IN", text: "The account needs you to sign in again. Do that in Settings." } }] }),
    getMessages: () => { if (fail) throw new Error("SQLITE_CORRUPT"); return [mail("a")]; }
  });
  await withScreen(page, async (list) => {
    await page.store.loadInitialData();
    const shown = list.querySelector("#messages-scroll-area").innerHTML;
    assert.match(shown, /could not be loaded/u);
    assert.doesNotMatch(shown, /Inbox is empty|SQLITE/u);
    const problems = list.querySelector("#mail-account-problems");
    assert.equal(problems.style.display, "block");
    for (const words of [/sign in again/u, /Last checked/u, /&lt;b&gt;Home/u, /doesn't know yet|doesn&#39;t know yet/u, /mail-account-settings/u]) assert.match(problems.innerHTML, words);
    fail = false;
    await list.querySelector("#messages-scroll-area").querySelector("#mail-list-again").click();
    await settle();
    assert.equal(page.store.getState().messages.length, 1);
    fail = true;
    await page.changed({ action: "sync" });
    assert.equal(page.store.getState().messages.length, 1, "what is shown stays when it can't be renewed");
  });
});

test("R9: Sync answers when the check is over, with what went wrong; pressing it twice checks once", async () => {
  let finish;
  const page = openWindow({ syncNow: () => new Promise((resolve) => { finish = resolve; }) });
  const app = Object.create(OsMailApp.prototype);
  const [one, two] = [page.store.syncNow(), page.store.syncNow()];
  let over = false; void one.then(() => { over = true; });
  await settle();
  assert.deepEqual([over, page.store.getState().isSyncing, page.asked("syncNow").length], [false, true, 1]);
  finish({ success: false, accounts: [{ accountId: "acc_1", label: "Home", success: false, problem: { code: "SIGN_IN", text: "x" } }] });
  assert.deepEqual(await one, { success: false, running: false, problems: [{ accountId: "acc_1", label: "Home", code: "SIGN_IN", text: "x" }] });
  await two;
  assert.equal(page.store.getState().isSyncing, false);
  assert.ok(app);
  page.store.destroy();
});

test("R6: older mail: what is here, then the servers, until there is none; a problem is said and can be tried again", async () => {
  let rows = Array.from({ length: 150 }, (_, i) => mail(`m${i}`)), answers = [{ added: 1, done: false, problems: [] }, { added: 0, done: false, problems: [{ label: "Home", text: "The mail server can't be reached. Mail tries again by itself." }] }, { added: 0, done: true, problems: [] }];
  const page = openWindow({ getMessages: ({ limit, offset = 0 }) => rows.slice(offset, offset + limit), loadOlder: () => { const a = answers.shift(); if (a.added) rows = [...rows, mail("older")]; return a; } });
  await withScreen(page, async (list) => {
    await page.store.loadInitialData();
    const end = () => list.querySelector("#messages-scroll-area").querySelector(".mail-list-end");
    assert.match(end().innerHTML, /Load older mail/u);
    assert.deepEqual(await page.store.loadMoreMessages(), { added: 1, done: false, problems: [] });
    assert.equal((await page.store.loadMoreMessages()).problems.length, 1);
    assert.match(end().innerHTML, /can&#39;t be reached|can't be reached/u);
    assert.match(end().innerHTML, /mail-load-older/u);
    assert.equal((await page.store.loadMoreMessages()).done, true);
    assert.match(end().innerHTML, /There is no older mail/u);
    assert.deepEqual(page.asked("loadOlder")[0], { virtualFolder: "all-inboxes" });
  });
});

test("R7: a search shows what is here at once, then what the servers have, and says when it is not complete", async () => {
  let answer;
  const page = openWindow({ getMessages: ({ search }) => (search ? [mail("here")] : [mail("a"), mail("b")]), searchMail: () => new Promise((resolve) => { answer = resolve; }) });
  await withScreen(page, async (list) => {
    await page.store.loadInitialData();
    const end = () => list.querySelector("#messages-scroll-area").querySelector(".mail-list-end").innerHTML;
    const search = page.store.setSearchQuery("invoice");
    await settle();
    assert.deepEqual(page.store.getState().messages.map((m) => m.id), ["here"]);
    assert.match(end(), /Searching the mail servers/u);
    answer({ messages: [mail("here"), mail("far", { date: "2020-01-01T00:00:00Z" })], complete: false, more: false, problems: [{ label: "Work", text: "The mail server is busy. Mail tries again by itself." }] });
    await search;
    assert.deepEqual(page.store.getState().messages.map((m) => m.id), ["here", "far"]);
    assert.match(end(), /There may be more[^]*Work[^]*busy/u);
    await page.changed({ action: "sync" });
    assert.deepEqual(page.store.getState().messages.map((m) => m.id), ["here", "far"], "what the servers found stays");
    const late = page.store.setSearchQuery("second"); await settle();
    const old = answer;
    const cleared = page.store.setSearchQuery("");
    old({ messages: [mail("far")], complete: true, problems: [] });
    await Promise.all([late, cleared]);
    assert.deepEqual(page.store.getState().messages.map((m) => m.id), ["a", "b"], "a late answer does not replace what is asked for now");
  });
});

test("the filter chips ask for the whole folder, not only for what is in the list", async () => {
  const page = openWindow();
  for (const [filter, asked] of [["unread", "isUnread"], ["starred", "isStarred"], ["attachments", "hasAttachment"]]) {
    await page.store.setFilter(filter);
    assert.equal(page.asked("getMessages").at(-1)[asked], true);
  }
  page.store.destroy();
});

test("M7: opening a mail that can't be marked read says so, in plain words", async () => {
  const page = openWindow({ getMessages: () => [mail("a"), mail("b", { flags: { unread: true } })], setFlags: () => { throw new Error("Invalid label: XYZZY"); } });
  await withScreen(page, async (list) => {
    await page.store.loadInitialData();
    await page.store.selectMessage("b"); await settle();
    const report = list.querySelector("#mail-action-report");
    assert.equal(report.style.display, "block");
    assert.match(report.innerHTML, /Mail b/u);
    assert.doesNotMatch(report.innerHTML, /XYZZY/u);
    assert.equal(page.store.getState().messages[1].flags.unread, true);
  });
});

test("R8: saving a file waits for the server, tells where it is, and says plainly when it can't", async () => {
  const answers = [{ pending: true }, { path: "/home/x/Downloads/bill.pdf", name: "bill.pdf" }];
  const message = mail("a", { attachments: [{ filename: "bill.pdf", sizeBytes: 9 }] });
  const page = openWindow({ getMessages: () => [message], saveAttachment: () => { const a = answers.shift(); if (!a) throw Object.assign(new Error("There is no space left on the disk, so the file can't be opened or saved."), { code: "MAIL_NO_SPACE" }); return a; } });
  await withScreen(page, async (list) => {
    await page.store.loadInitialData();
    assert.equal((await page.store.saveAttachment(message, 0)).name, "bill.pdf");
    assert.match(list.querySelector("#mail-action-report").innerHTML, /bill\.pdf is in Downloads[^]*mail-action-report-open/u);
    assert.equal(await page.store.saveAttachment(message, 0), null);
    assert.match(page.store.getState().actionReport.notice, /^bill\.pdf: There is no space left/u);
  });
});

test("R8: Cc is shown, and a picture that is part of the mail shows without asking for remote ones", async () => {
  const message = mail("a", { bodyHtml: '<p>x</p><img src="cid:logo@x">', cc: [{ name: "Cee", address: "c@example.test" }], attachments: [{ filename: "doc.pdf", sizeBytes: 3 }, { filename: "logo.png", contentType: "image/png", cid: "logo@x", inline: true, sizeBytes: 3 }] });
  const page = openWindow({ getMessages: () => [message], readAttachment: ({ index }) => { assert.equal(index, 1); return { sizeBytes: 3, offset: 0, contentBase64: btoa("png") }; } });
  await withScreen(page, async (_list, pane) => {
    await page.store.loadInitialData();
    await settle(20);
    assert.match(pane.innerHTML, /Cc: Cee/u);
    assert.match(pane.innerHTML, /data:image\/png;base64,cG5n/u);
    assert.doesNotMatch(pane.innerHTML, /btn-load-images-once|logo\.png/u);
    assert.match(pane.innerHTML, /doc\.pdf/u);
  });
});

test("S3: Load Once is for this conversation only, and a trusted sender's mails are that sender's only", async () => {
  const remote = '<img src="https://track.example.test/p.gif">';
  const a = mail("a", { threadId: "t", bodyHtml: remote }), b = mail("b", { bodyHtml: remote }), c = mail("c", { threadId: "t", bodyHtml: remote, from: { name: "Eve", address: "eve@example.test" } });
  let thread = null;
  const page = openWindow({ getMessages: () => [a, b], getThread: ({ threadId }) => thread || [a, b].filter((m) => m.threadId === threadId) });
  await withScreen(page, async (_list, pane) => {
    const remoteAllowed = () => (pane.innerHTML.match(/img-src data: cid: https:/gu) || []).length;
    await page.store.loadInitialData();
    assert.equal(remoteAllowed(), 0);
    await pane.querySelector("#btn-load-images-once").click();
    assert.equal(remoteAllowed(), 1);
    await page.store.selectMessage("b");
    assert.equal(remoteAllowed(), 0, "the next mail asks again");
    await page.store.selectMessage("a");
    assert.equal(remoteAllowed(), 0);
    await pane.querySelector("#btn-load-images-always").click();
    assert.equal(remoteAllowed(), 1);
    thread = [a, c]; // somebody else writes into the conversation
    page.pane.expandedMessageIds.add("a");
    await page.changed({ action: "sync" });
    assert.equal(remoteAllowed(), 1);
    assert.match(pane.innerHTML, /btn-load-images-once/u);
  });
});

test("R8: a reply quotes text as text and takes the whole mail; a forward names the files it takes along", async () => {
  const whole = mail("a", { bodyText: "1 < 2 <img src=x onerror=1>", from: { name: "A <b>", address: "a@example.test" }, attachments: [{ filename: "bill.pdf" }] });
  const page = openWindow({ getMessage: () => whole });
  await page.store.openReplyComposer({ ...whole, bodyText: "", bodyOmitted: true }, "forward");
  const { draft } = page.store.getState().composer;
  assert.match(draft.bodyHtml, /1 &lt; 2 &lt;img/u);
  assert.doesNotMatch(draft.bodyHtml, /<img|<b> &lt;/u);
  assert.deepEqual(draft.attachments, [{ filename: "bill.pdf", receivedIn: { messageId: "a", index: 0 } }]);
  page.store.destroy();
});
