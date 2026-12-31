// Folders, spam and trash in the Mail window (docs/usage.md M9-M12, R12): what a person presses and what follows.
import test from "node:test";
import assert from "node:assert/strict";
import { MailStateStore } from "../src/client/MailStateStore.js";
import { MailFolders, bindMoveMenu } from "../src/client/MailFolders.js";
import { MailSidebar } from "../src/client/components/MailSidebar.js";
import { MailMessageList } from "../src/client/components/MailMessageList.js";
import { MailDetailPane } from "../src/client/components/MailDetailPane.js";
import { OsMailApp } from "../src/client/components/OsMailApp.js";
import { ScreenElement } from "./helpers/composer-screen.js";

const standard = () => [["inbox", "Inbox"], ["sent", "Sent"], ["drafts", "Drafts"], ["archive", "Archive"], ["spam", "Spam"], ["trash", "Trash"]].map(([id, name]) => ({ id, name, role: id, unreadCount: 0 }));
const held = { trash: { total: 7, onlyHere: 0 }, spam: { total: 2, onlyHere: 0 } };
const mail = (id, more = {}) => ({ id, threadId: `t-${id}`, accountId: "a1", folderId: "inbox", subject: `Mail ${id}`, date: "2026-12-20T10:00:00Z", flags: {}, from: { address: "ada@example.test" }, to: [], bodyText: "Hi", attachments: [], ...more });

async function withMail(server, run, { answers = {} } = {}) {
  const names = ["translationManager", "document", "window", "localStorage", "requestAnimationFrame"], before = names.map((n) => globalThis[n]), kept = new Map();
  globalThis.translationManager = { t: (key, values = {}) => key.replace(/\{(\w+)\}/gu, (_, name) => values[name] ?? "") };
  globalThis.document = { createElement: (name) => new ScreenElement(name), addEventListener() {}, removeEventListener() {}, body: new ScreenElement("body") };
  globalThis.window ||= globalThis;
  globalThis.localStorage = { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, v) };
  globalThis.requestAnimationFrame = (fn) => fn();
  const calls = [], said = [], asked = [];
  const page = { calls, said, asked, accounts: [{ accountId: "a1", accountLabel: "Home", email: "me@example.test", emptiable: held, folders: [...standard(), { id: "folder_1", name: "Räkningar", role: "server", unreadCount: 3 }] }, { accountId: "a2", accountLabel: "Work", email: "w@example.test", emptiable: held, folders: [...standard(), { id: "folder_2", name: "Clients", role: "label", unreadCount: 0 }] }], rows: [mail("m1"), mail("m2", { accountId: "a2" })] };
  const answer = { getInboxes: () => ({ unified: {}, accounts: page.accounts }), getMessages: () => page.rows, getThread: () => [], getOutbox: () => [], moveMessages: ({ messageIds }) => ({ moved: messageIds, failed: [], localOnly: [] }), ...server };
  page.of = (name) => calls.filter(([m]) => m === `MailRpc.${name}`).map(([, a]) => a);
  page.store = new MailStateStore({ rpc: async (method, args = {}) => { calls.push([method, args]); return answer[method.split(".")[1]](args); } });
  page.folders = new MailFolders(page.store, { prompt: async (q, o) => { asked.push([q, o.title]); return answers.name; }, confirm: async (q, o) => { asked.push([q, o.title]); return answers.yes ?? true; }, alert: async (q, o) => { said.push([o.title, q]); } });
  page.list = new MailMessageList(page.store, page.folders); page.pane = new MailDetailPane(page.store, { folders: page.folders }); page.sidebar = new MailSidebar(page.store, page.folders);
  try { for (const v of [page.list, page.pane, page.sidebar]) v.render(page.store.getState()); await page.store.loadInitialData(); await run(page); } finally { page.store.destroy(); names.forEach((n, i) => { globalThis[n] = before[i]; }); }
}

test("M10: New Folder asks for the name and makes the folder; a refusal is said and no folder appears", async () => {
  let refuse = false;
  await withMail({ createFolder: ({ accountId, name }) => { if (refuse) throw Object.assign(new Error("There is a folder with this name already."), { code: "MAIL_FOLDER_EXISTS" }); return { id: "folder_9", accountId, name }; } }, async (page) => {
    assert.equal((await page.folders.create("a1")).id, "folder_9");
    assert.deepEqual(page.of("createFolder"), [{ accountId: "a1", name: "Trips" }]);
    assert.match(page.asked[0][0], /Home/u);
    refuse = true;
    assert.equal(await page.folders.create("a1"), null);
    assert.deepEqual(page.said, [["The folder was not created", "There is a folder with this name already."]]);
  }, { answers: { name: " Trips " } });
});

test("M10: an error that is not worded for people is not shown", async () => {
  await withMail({ createFolder: () => { throw Object.assign(new Error("ECONNRESET at 10.0.0.1"), { code: "X" }); } }, async (page) => {
    await page.folders.create("a1");
    assert.deepEqual(page.said, [["The folder was not created", "That did not work. Try again."]]);
  }, { answers: { name: "x" } });
});

test("the app gives the sidebar its folder actions, with the window's own dialogs", () => {
  assert.match(OsMailApp.prototype.initialize.toString(), /new MailSidebar\(this\.store, this\.folders\)/u);
  assert.match(OsMailApp.prototype.initialize.toString(), /promptDialog/u);
});

test("R12: the sidebar shows Spam and each account's own folders, and follows a new name or count", async () => {
  await withMail({}, async (page) => {
    page.sidebar.expandedAccounts.add("a1"); page.sidebar.render(page.store.getState());
    const html = () => page.sidebar.container.innerHTML;
    assert.match(html(), /data-folder="spam" data-account="all"/u);
    assert.match(html(), /Räkningar/u);
    assert.match(html(), /data-remove-folder="folder_1"/u);
    assert.doesNotMatch(html(), /data-remove-folder="inbox"/u);
    page.accounts = structuredClone(page.accounts); page.accounts[0].folders.at(-1).name = "Bills";
    await page.store.refreshInboxes();
    assert.match(html(), /Bills/u);
  });
});

test("M10: a removed folder that was open gives way to All Inboxes, also when it was removed elsewhere", async () => {
  await withMail({ deleteFolder: () => ({ success: true }) }, async (page) => {
    await page.store.setFolder("folder_1", "a1");
    assert.deepEqual(page.of("getMessages").at(-1), { accountId: "a1", folderId: "folder_1", limit: 150 });
    await page.folders.remove("folder_1");
    assert.equal(page.store.getState().activeFolder, "all-inboxes");
    await page.store.setFolder("folder_2", "a2");
    assert.match((await page.folders.remove("folder_2"), page.asked.at(-1)[0]), /label Clients/u);
    await page.store.setFolder("folder_1", "a1");
    page.accounts = structuredClone(page.accounts); page.accounts[0].folders.pop();
    await page.store.refreshInboxes();
    assert.equal(page.store.getState().activeFolder, "all-inboxes");
  });
});

test("R12: older mail of a folder is asked from the server too", async () => {
  await withMail({ loadOlder: () => ({ added: 0, done: true, problems: [] }) }, async (page) => {
    await page.store.setFolder("folder_1", "a1");
    assert.equal((await page.store.loadMoreMessages()).done, true);
    assert.deepEqual(page.of("loadOlder"), [{ folderId: "folder_1", accountId: "a1" }]);
  });
});

test("M9: the menu offers the folders of the mail's account; mails of two accounts share only the common ones", async () => {
  await withMail({}, async (page) => {
    const rows = page.store.getState().messages, names = (r) => page.folders.targets(r).map((t) => t.name);
    assert.deepEqual(names([rows[0]]), ["Archive", "Spam", "Trash", "Räkningar"]);
    assert.deepEqual(names(rows), ["Archive", "Spam", "Trash"]);
    const button = new ScreenElement("button"), menu = new ScreenElement("div"), moved = [];
    menu.style.display = "none"; menu.contains = () => true;
    bindMoveMenu(button, menu, { esc: String, targets: () => page.folders.targets([rows[0]]), move: (to) => moved.push(to) });
    await button.click();
    assert.equal(menu.style.display, "flex");
    assert.match(menu.innerHTML, /data-move-dest="folder_1" data-i18n-skip>Räkningar/u);
    await menu.fire("click", { target: { closest: () => ({ getAttribute: () => "folder_1" }) } });
    assert.deepEqual([moved, menu.style.display], [["folder_1"], "none"]);
  });
});

test("M11: Report Spam and Not Spam move the whole conversation", async () => {
  await withMail({}, async (page) => {
    assert.match(page.pane.container.innerHTML, /title="Report Spam"/u);
    await page.pane.container.querySelector("#btn-spam").click();
    assert.deepEqual(page.of("moveMessages")[0], { messageIds: ["m1"], targetFolderId: "spam", includeThread: true });
    await page.store.setFolder("spam");
    assert.match(page.pane.container.innerHTML, /title="Not Spam"/u);
    await page.pane.container.querySelector("#btn-spam").click();
    assert.equal(page.of("moveMessages")[1].targetFolderId, "inbox");
  });
});

test("M12: Empty Trash asks with the number of mails; what a server did not delete is said", async () => {
  await withMail({ emptyFolder: () => ({ success: false, deleted: 3, problems: [{ label: "Work", text: "The mail server is busy. Try again later." }] }) }, async (page) => {
    await page.store.setFolder("trash");
    const button = page.list.container.querySelector("#mail-empty-folder");
    assert.equal(button.textContent, "Empty Trash");
    await button.click(); await new Promise((r) => setTimeout(r, 5));
    assert.match(page.asked[0][0], /There are 14 /u);
    assert.deepEqual(page.of("emptyFolder"), [{ folder: "trash" }]);
    assert.match(page.store.getState().actionReport.notice, /Work: The mail server is busy/u);
    await page.store.setFolder("inbox", "a1");
    assert.equal(page.list.container.querySelector("#mail-folder-bar").style.display, "none");
  });
});

test("M12: the question also counts the mails of removed accounts, and says what no mail server has", async () => {
  const accounts = [{ accountId: "a1", accountLabel: "Home", folders: standard(), emptiable: { trash: { total: 3, onlyHere: 1 } } }];
  await withMail({ getInboxes: () => ({ unified: {}, accounts, emptiable: { trash: { total: 4, onlyHere: 4 } } }) }, async (page) => {
    await page.store.setFolder("trash");
    await page.folders.empty("trash");
    assert.match(page.asked[0][0], /There are 7 /u);
    assert.match(page.asked[0][0], /Only on this computer, not on any mail server: 5\./u);
    await page.store.setFolder("trash", "a1");
    await page.folders.empty("trash");
    assert.match(page.asked[1][0], /There are 3 [^]*server: 1\./u);
  }, { answers: { yes: false } });
});

test("M12: without a yes nothing is deleted", async () => {
  await withMail({}, async (page) => {
    await page.store.setFolder("spam", "a1");
    assert.equal(await page.folders.empty("spam"), null);
    assert.match(page.asked[0][0], /There are 2 /u);
    assert.deepEqual(page.of("emptyFolder"), []);
  }, { answers: { yes: false } });
});
