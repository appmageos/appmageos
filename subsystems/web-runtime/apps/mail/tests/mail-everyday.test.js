// What a person does in the Mail window, done with the app's commands, and what both see when it fails (docs/usage.md M12, M17, M18, W3, W13, W18, W19, S3).
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { OsMailApp } from "../src/client/components/OsMailApp.js";
import { MailDetailPane } from "../src/client/components/MailDetailPane.js";
import { MailSidebar } from "../src/client/components/MailSidebar.js";
import { UiController } from "../../system-ui-server/src/client/core/UiController.js";
import { draftServer, openScreen, ScreenElement } from "./helpers/composer-screen.js";

const accounts = [{ accountId: "acc_1", accountLabel: "Me", email: "me@example.com", signature: "Ada", moreSignatures: [{ name: "Short", text: "A." }] }, { accountId: "acc_2", accountLabel: "Work", email: "w@example.com", signature: "Work Ada" }];
const mail = (id, more = {}) => ({ id, threadId: `t-${id}`, accountId: "acc_1", subject: `About ${id}`, messageIdHeader: `<${id}@x.example>`, date: "2026-12-20T10:00:00Z", flags: {}, from: { name: "Bob", address: "bob@example.org" }, to: [{ address: "me@example.com" }, { address: "eve@example.org" }], cc: [{ address: "cy@example.org" }], bodyText: `Text of ${id}`, attachments: [{ filename: "a.pdf", sizeBytes: 3 }], ...more });

/** Mail's commands over the real store, composer, sidebar and reading pane; `mails` are on the server, `shown` in the open list. */
async function withApp(run, { mails = [mail("a"), mail("b")], shown = ["a"], answer = null } = {}) {
  const server = draftServer(), former = { localStorage: globalThis.localStorage };
  const style = Object.getOwnPropertyDescriptor(OsMailApp.prototype, "applyStyles");
  const kept = new Map();
  globalThis.localStorage = { getItem: k => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, v) };
  Object.defineProperty(OsMailApp.prototype, "applyStyles", { configurable: true, value() {} });
  const screen = await openScreen(async (method, args) => {
    const own = await answer?.(method, args);
    if (own !== undefined) return own;
    if (method === "MailRpc.getMessage") return structuredClone(mails.find(m => m.id === args.messageId)) || server.answer(method, args);
    if (method === "MailRpc.getThread" && args.inTrash) return (screen.trashed || []).map(id => ({ id }));
    if (method === "MailRpc.getThread") return mails.filter(m => m.threadId === args.threadId);
    if (method === "MailRpc.getMessages") return mails.filter(m => shown.includes(m.id));
    return server.answer(method, args);
  }, null, { accounts });
  let app;
  try {
    await screen.store.closeComposer({ save: false });
    app = new OsMailApp({ appClient: null });
    Object.assign(app, { store: screen.store, composerModal: screen.composer, _mailLoaded: true });
    app.asked = [];
    app.detailPane = new MailDetailPane(screen.store, { confirmDialog: async (text, options) => { app.asked.push([text, options]); return app.yes === true; } });
    app.sidebar = new MailSidebar(screen.store);
    const controller = Object.create(UiController.prototype);
    Object.assign(controller, { commands: new Map(), controls: new Map(), instanceId: "mail", generation: 1, register() {}, runtimeContext() { return { controllerInstanceId: "mail", generation: 1 }; } });
    app.uiController = controller; app.initializeCapabilities(); app.markCapabilitiesReady();
    screen.store.setState({ messages: mails.filter(m => shown.includes(m.id)) });
    await run({ app, screen, server, store: screen.store, draft: () => screen.store.getState().composer.draft });
  } finally {
    server.failSave = null; // a draft that waits for the disk is saved now, so nothing keeps running
    app?.detailPane.destroy(); app?.sidebar.destroy();
    if (app) { app.store = null; app.composerModal = null; app.detailPane = null; app.sidebar = null; app.destroy(); }
    screen.leave();
    if (style) Object.defineProperty(OsMailApp.prototype, "applyStyles", style); else delete OsMailApp.prototype.applyStyles;
    globalThis.localStorage = former.localStorage;
  }
}
const notice = store => store.getState().actionReport?.notice;
const html = screen => screen.get("composer-editor").innerHTML;

test("M17: mail.message.open shows a mail that the open list doesn't have, and marks it read", () => withApp(async ({ app, screen, store }) => {
  const done = await app.openMail({ messageId: "b" });
  assert.equal(done.verification.passed, true);
  const state = store.getState();
  assert.deepEqual([state.selectedMessageId, state.selectedMessage.flags.unread, state.messages.map(m => m.id)], ["b", false, ["a"]]);
  assert.deepEqual(screen.called("MailRpc.setFlags"), [{ messageId: "b", flags: { unread: false } }]);
}, { mails: [mail("a"), mail("b", { flags: { unread: true } })] }));

test("M17: a clicked notification opens its mail in any folder; one that is gone is said", () => withApp(async ({ app, store }) => {
  assert.equal(await app.openMessageWhenLoaded("b"), true);
  assert.equal(store.getState().selectedMessageId, "b");
  assert.equal(await app.openMessageWhenLoaded("gone"), false);
  assert.equal(notice(store), "This mail is no longer here.");
  assert.equal(store.getState().selectedMessageId, "b", "what was open stays");
  await assert.rejects(app.openMail({ messageId: "gone" }), { code: "CONTROL_NOT_ACTIONABLE" });
}));

for (const [type, to, cc, files, subject] of [["reply", ["bob@example.org"], [], 0, "Re: About b"], ["replyAll", ["bob@example.org"], ["eve@example.org", "cy@example.org"], 0, "Re: About b"], ["forward", [], [], 1, "Fwd: About b"]]) {
  test(`W19: mail.reply.open with ${type} fills the composer as the button does, sends nothing`, () => withApp(async ({ app, screen, server, store, draft }) => {
    const done = await app.openReply({ messageId: "b", type, body: "First <b>\n\nSecond" });
    assert.equal(done.verification.passed, true); assert.equal(done.result.sent, false);
    const d = draft();
    assert.deepEqual([d.to.map(p => p.address), d.cc.map(p => p.address), d.attachments.length, d.subject, d.inReplyTo], [to, cc, files, subject, "<b@x.example>"]);
    assert.match(d.bodyHtml, /^<p>First &lt;b&gt;<\/p><p>Second<\/p><p>-- <br>Ada<\/p>.*<blockquote><p>Text of b/u);
    assert.equal(server.sent.length, 0);
    await store.closeComposer({ save: false });
    await store.openMessage("b");
    await app.openReply({ type });
    assert.deepEqual([draft().to.map(p => p.address), draft().subject], [to, subject], "without an id it is the open mail");
  }));
}

test("W19: an answer to a mail that is gone or can't be read opens nothing and says why; a draft is not answered", () => withApp(async ({ app, store }) => {
  await assert.rejects(app.openReply({ messageId: "gone" }), /no longer here/u);
  await assert.rejects(app.openReply({ messageId: "broken" }), /could not be opened/u);
  assert.equal(await store.openReplyComposer({ ...mail("broken"), bodyOmitted: true }), false, "the button too");
  await assert.rejects(app.openReply({ messageId: "d" }), { code: "INVALID_COMMAND_INPUT" });
  await assert.rejects(app.openReply({}), /No mail is open/u);
  assert.equal(store.getState().composer.isOpen, false);
}, { mails: [mail("d", { flags: { draft: true } })], shown: ["d"], answer: (method, args) => { if (method === "MailRpc.getMessage" && args.messageId === "broken") throw new Error("SQLITE_BUSY"); } }));

test("W2: a reply doesn't replace a draft that can't be saved", () => withApp(async ({ app, screen, server, draft }) => {
  await app.composeNewMail({});
  await screen.addPerson("to", "x@example.org");
  server.failSave = new Error("disk");
  await assert.rejects(app.openReply({ messageId: "a" }), { code: "CONTROL_NOT_ACTIONABLE" });
  assert.deepEqual(draft().to.map(p => p.address), ["x@example.org"]);
}));

test("W19: a text written anew leaves the signature and the quoted mail, once", () => withApp(async ({ app, screen }) => {
  await app.openReply({ messageId: "a" }); await screen.settle(5);
  await app.composerWrite({ body: "Yes" });
  assert.match(html(screen), /^<p>Yes<\/p><p>-- <br>Ada<\/p><p><\/p><hr>|^<p>Yes<\/p><p>-- <br>Ada<\/p><hr>/u);
  assert.equal(html(screen).match(/Text of a/gu).length, 1);
  await app.composerWrite({ body: "No" });
  assert.equal(html(screen).match(/<blockquote/gu).length, 1);
  assert.doesNotMatch(html(screen), /Yes/u);
}));

test("W13, W16: sender, signature and template of the open draft; what doesn't exist is refused", () => withApp(async ({ app, screen, server }) => {
  await app.composeNewMail({}); await screen.settle(5);
  assert.equal((await app.composerSender({ accountId: "acc_2" })).result.accountId, "acc_2");
  assert.match(html(screen), /Work Ada/u);
  await assert.rejects(app.composerSender({ accountId: "acc_9" }), { code: "INVALID_COMMAND_INPUT" });
  await app.composerSender({ accountId: "acc_1" });
  await app.composerSignature({ name: "Short" });
  assert.match(html(screen), /-- <br>A\.<\/p>/u);
  await assert.rejects(app.composerSignature({ name: "Long" }), { code: "INVALID_COMMAND_INPUT" });
  await app.composerSignature({ none: true });
  assert.doesNotMatch(html(screen), /-- <br>/u);
  await app.composerTemplate({ templateId: "t1" });
  assert.match(html(screen), /<p>Thank you<\/p>/u);
  assert.equal(screen.get("composer-subject-input").value, "Thanks");
  await assert.rejects(app.composerTemplate({ templateId: "t2" }), { code: "INVALID_COMMAND_INPUT" });
  assert.equal(server.sent.length, 0);
}, { answer: method => method === "MailRpc.getTemplates" ? { templates: [{ id: "t1", name: "T", subject: "Thanks", bodyHtml: "<p>Thank you</p>" }] } : undefined }));

test("W19: formatted text goes through the shared renderer, and the draft's formatting can be read", () => withApp(async ({ app, screen }) => {
  await app.composeNewMail({}); await screen.settle(5);
  window.marked = { Marked: class { parse(text) { return `<p><strong>${text.replaceAll("*", "")}</strong></p>`; } } };
  await app.composerWrite({ body: "**Hello**", format: "markdown" });
  assert.match(html(screen), /^<p><strong>Hello<\/strong><\/p>/u);
  const { result } = await app.composerRead({});
  assert.match(result.bodyHtml, /<strong>Hello/u); assert.equal(result.accountId, "acc_1"); assert.ok("draftId" in result);
}));

test("M18: the composer goes to full size and back with its button, which says what it does next", () => withApp(async ({ app, screen }) => {
  await app.composeNewMail({}); await screen.settle(5);
  const button = screen.get("btn-toggle-expand"), box = screen.get(".mail-composer-window");
  await button.click();
  assert.deepEqual([box.classes.has("fullscreen"), button.title], [true, "Restore"]);
  await button.click();
  assert.deepEqual([box.classes.has("fullscreen"), box.classes.has("docked"), button.title], [false, true, "Maximize (Full View)"]);
  assert.equal((await app.setView({ composer: "full" })).verification.passed, true);
  assert.equal(box.classes.has("fullscreen"), true);
}));

test("M18: mail.view.set changes only what is given", () => withApp(async ({ app, screen, store }) => {
  const done = await app.setView({ filter: "unread", background: "light", sidebar: "icons" });
  assert.equal(done.verification.passed, true);
  assert.deepEqual(done.result, { filter: "unread", background: "light", sidebar: "icons", composer: null });
  assert.equal(screen.called("MailRpc.getMessages").at(-1).isUnread, true);
  assert.deepEqual((await app.setView({ sidebar: "full" })).result, { filter: "unread", background: "light", sidebar: "full", composer: null });
  await assert.rejects(app.setView({ composer: "full" }), { code: "CONTROL_NOT_ACTIONABLE" });
  await store.openMessage("a");
  await app.setView({ conversation: "folded" });
  assert.ok(app.detailPane.collapsedMessageIds.has("a"));
  await app.setView({ conversation: "unfolded" });
  assert.ok(app.detailPane.expandedMessageIds.has("a") && !app.detailPane.collapsedMessageIds.has("a"));
}));

test("M5: mail.selection.set marks rows of the open list, and no others", () => withApp(async ({ app, store }) => {
  assert.equal((await app.setSelection({ rows: "all" })).result.selected, 2);
  await app.setSelection({ messageIds: ["b"] });
  assert.deepEqual([...store.getState().selectedMessageIds], ["b"]);
  await assert.rejects(app.setSelection({ messageIds: ["zz"] }), { code: "INVALID_COMMAND_INPUT" });
  await assert.rejects(app.setSelection({}), { code: "INVALID_COMMAND_INPUT" });
  assert.deepEqual([...store.getState().selectedMessageIds], ["b"]);
  assert.equal((await app.setSelection({ rows: "none" })).result.selected, 0);
}, { shown: ["a", "b"] }));

test("S3: mail.pictures.show loads what was held back, for this conversation or this sender", () => withApp(async ({ app, store }) => {
  await store.openMessage("a");
  await assert.rejects(app.showPictures({}), /No picture is held back/u);
  await store.openMessage("p");
  const remote = store.getState().selectedMessage;
  assert.equal(app.detailPane._imagesAllowed(remote), false);
  await app.showPictures({});
  assert.equal(app.detailPane._imagesAllowed(remote), true);
  await store.openMessage("a"); await store.openMessage("p");
  assert.equal(app.detailPane._imagesAllowed(remote), false, "once was for that time");
  await app.showPictures({ always: true });
  assert.deepEqual(app.detailPane._getTrustedSenders(), ["bob@example.org"]);
}, { mails: [mail("a"), mail("p", { bodyHtml: `<img src="https://t.example/x.png">` })] }));

test("M12: Delete Permanently asks first, and only a yes deletes", () => withApp(async ({ app, screen, store }) => {
  await store.openMessage("a");
  screen.trashed = ["a", "a2"];
  assert.equal(await app.detailPane.deleteForGood(store.getState().selectedMessage), null);
  assert.equal(screen.called("MailRpc.deleteThread").length, 0);
  assert.match(app.asked[0][0], /^Delete 2 mails .*mail server too.*can't be undone/u);
  app.yes = true;
  await app.detailPane.deleteForGood(store.getState().selectedMessage);
  assert.deepEqual(screen.called("MailRpc.deleteThread"), [{ threadId: "t-a", permanent: true, messageIds: ["a", "a2"] }]);
  screen.trashed = ["a"];
  await app.detailPane.deleteForGood(store.getState().selectedMessage);
  assert.match(app.asked[2][0], /^Delete this mail for good/u);
  screen.trashed = [];
  assert.equal(await app.detailPane.deleteForGood(store.getState().selectedMessage), null, "restored elsewhere: no question, nothing deleted");
  assert.deepEqual([app.asked.length, screen.called("MailRpc.deleteThread").length], [3, 2]);
  assert.match(notice(store), /no longer in Trash/u);
}));

test("only what is declared as reading mail answers with the text of one", () => withApp(async ({ app, screen, store }) => {
  // Every command of Mail is tried here, or named with why its answer can't hold a mail's text.
  const TEXT = "Words of somebody else", tried = {
    "mail.message.open": { messageId: "a" }, "mail.selection.set": { rows: "all" }, "mail.view.set": { filter: "all" }, "mail.search.set": { query: "x" }, "mail.folder.open": { folder: "inbox" },
    "mail.reply.open": { messageId: "a", type: "reply" }, "mail.composer.recipients.set": { to: ["dee@example.org"] }, "mail.composer.write": { body: "Thank you" },
    "mail.composer.sender.set": { accountId: "acc_2" }, "mail.composer.signature.set": { none: true }, "mail.composer.template.insert": { templateId: "t1" },
    "mail.composer.attach": { path: "/home/u/a.txt" }, "mail.composer.attachment.remove": { filename: "a.txt" }
  };
  const ANSWERS_DONE = ["mail.compose.open", "mail.composer.close", "mail.composer.discard", "mail.draft.open", "mail.message.save", "mail.attachment.save", "mail.conversation.print", "mail.list.older",
    "mail.pictures.show", "mail.rules.open", "mail.send.undo", "mail.settings.open", "mail.sync.now"];
  const catalogue = JSON.parse(await readFile(new URL("../../../../../project/agent-contracts/generated/catalogue.json", import.meta.url), "utf8"));
  const commands = catalogue.sources.apps.apps.find(a => a.id === "org.appmage.Mail").commands.filter(c => c.risk && !c.private);
  assert.deepEqual(commands.map(c => c.id).filter(id => !tried[id] && !ANSWERS_DONE.includes(id)), [], "a new command is tried here too");
  const source = await readFile(new URL("../src/client/components/OsMailApp.js", import.meta.url), "utf8");
  const own = Object.fromEntries([...source.matchAll(/^ {2}(\w+) = command\(\{\s*id: "([^"]+)"/gmu)].map(([, field, id]) => [id, (input) => app[field](input)]));
  let quoted = 0;
  for (const [id, input] of Object.entries(tried)) {
    if (!own[id]) assert.fail(`${id} is not a command`);
    const result = await own[id](input);
    if (store.getState().composer.isOpen && app.composerModal.readOpenDraft().body.includes(TEXT)) quoted += 1;
    assert.doesNotMatch(JSON.stringify(result ?? null), new RegExp(TEXT, "u"), id);
  }
  assert.ok(quoted >= 6, "the draft quoted the mail meanwhile");
}, { mails: [mail("a", { bodyText: "Words of somebody else", bodyHtml: "<p>Words of somebody else</p>" })], answer: (method) => (method === "MailRpc.getTemplates" ? { templates: [{ id: "t1", name: "T", subject: "", bodyHtml: "<p>T</p>" }] } : undefined) }));

test("the sidebar's numbers follow when only drafts, stars or snoozed mails change", () => withApp(async ({ app, store }) => {
  const inboxes = { allInboxesUnread: 1, allStarred: 0, allDrafts: 1, allSnoozed: 0 };
  store.setState({ inboxes });
  store.setState({ inboxes: { ...inboxes, allDrafts: 7, allStarred: 5 } });
  assert.match(app.sidebar.container.innerHTML, />7<\/span>/u); assert.match(app.sidebar.container.innerHTML, />5<\/span>/u);
}));

test("W3: a composer closes when its draft was sent or deleted from another place, not while something is unsaved", () => withApp(async ({ app, screen, server, store }) => {
  await app.composeNewMail({}); await screen.settle(5);
  await screen.addPerson("to", "x@example.org");
  assert.equal(await screen.composer.saveForLeaving(), true);
  assert.equal(await store.openDraftMayBeGone(), false, "the draft is there");
  const { draftId } = (await app.composerRead({})).result;
  assert.ok(server.drafts.delete(draftId));
  await screen.addPerson("cc", "y@example.org");
  assert.equal(await store.openDraftMayBeGone(), false, "what isn't saved stays");
  await screen.composer.saveForLeaving();
  server.drafts.clear();
  assert.equal(await store.openDraftMayBeGone(), true);
  assert.equal(store.getState().composer.isOpen, false);
  assert.match(notice(store), /sent or deleted from another place/u);
}));

test("M6: F5 checks for mail and Ctrl+[ makes the sidebar small", () => withApp(async ({ app, store }) => {
  const former = globalThis.window; globalThis.window = Object.assign(new EventTarget(), { DOMPurify: former.DOMPurify });
  let checks = 0; store.syncNow = async () => { checks += 1; };
  try {
    app._bindGlobalKeybindings();
    const press = (key, ctrlKey = false) => { const e = new Event("keydown", { cancelable: true }); Object.defineProperty(e, "key", { value: key }); Object.defineProperty(e, "ctrlKey", { value: ctrlKey }); window.dispatchEvent(e); return e.defaultPrevented; };
    assert.deepEqual([press("F5"), checks, press("[", true), app.sidebar.isCollapsed], [true, 1, true, true]);
    window.removeEventListener("keydown", app._mailKeydown); app._mailKeydown = null;
  } finally { globalThis.window = former; }
}));

test("the menu's entries do what their commands do", () => withApp(async ({ app, store }) => {
  const ran = []; app.titlebarCommand = async (...call) => { ran.push(call); };
  const entries = new Map(app.menuEntries().flatMap(menu => menu.items).filter(item => item.id).map(item => [item.id, item]));
  const choose = id => entries.get(id).action();
  for (const filter of ["unread", "starred", "all"]) { choose(`mail.filter.${filter}`); assert.equal(store.getState().filter ?? store.getState().activeFilter, filter); }
  choose("mail.selection.all"); assert.deepEqual([...store.getState().selectedMessageIds], ["a", "b"]);
  choose("mail.selection.clear"); assert.equal(store.getState().selectedMessageIds.size, 0);
  const before = (await app.setView({})).result.background;
  choose("mail.theme.toggle"); assert.notEqual((await app.setView({})).result.background, before);
  for (const id of ["mail.sync", "mail.print", "mail.message.save", "mail.rules", "mail.settings"]) choose(id);
  assert.deepEqual(ran, [["mail.sync.now", {}], ["mail.conversation.print", {}], ["mail.message.save", {}], ["mail.rules.open", {}], ["mail.settings.open", {}]]);
}, { shown: ["a", "b"] }));

test("mail.draft.open, mail.composer.close and mail.composer.discard: a draft is kept, opened again and thrown into Trash", () => withApp(async ({ app, screen, server, store, draft }) => {
  await app.composeNewMail({}); await screen.settle(5);
  await app.composerWrite({ subject: "Kept", body: "Text" });
  assert.equal((await app.composerClose({})).verification.passed, true);
  const [id] = server.drafts.keys();
  assert.equal(server.drafts.get(id).subject, "Kept");
  assert.equal((await app.draftOpen({ messageId: id })).verification.passed, true); await screen.settle(5);
  assert.equal(draft().subject, "Kept");
  await assert.rejects(app.draftOpen({ messageId: "none" }), { code: "CONTROL_NOT_ACTIONABLE" });
  assert.equal(store.getState().composer.isOpen, true, "the open draft stays");
  assert.equal((await app.composerDiscard({})).result.inTrash, true);
  assert.deepEqual(server.trashed, [id]);
}));

test("mail.composer.close: a draft that can't be saved stays open", () => withApp(async ({ app, screen, server, store }) => {
  await app.composeNewMail({}); await screen.settle(5); await app.composerWrite({ subject: "Kept", body: "Text" });
  server.failSave = Object.assign(new Error("full"), { code: "DISK_FULL" });
  await screen.addPerson("to", "x@example.org");
  await assert.rejects(app.composerClose({}), { code: "CONTROL_NOT_ACTIONABLE" });
  assert.equal(store.getState().composer.isOpen, true);
  server.failSave = null;
}));

test("mail.composer.attach and mail.composer.attachment.remove work on the open draft; a name that isn't there is refused", () => withApp(async ({ app, screen }) => {
  await app.composeNewMail({}); await screen.settle(5);
  await app.composerAttach({ path: "/home/me/plan.txt" });
  assert.deepEqual(screen.files(), ["plan.txt"]);
  await assert.rejects(app.composerDetach({ filename: "other.txt" }), { code: "INVALID_COMMAND_INPUT" });
  await app.composerDetach({ filename: "plan.txt" });
  assert.deepEqual(screen.files(), []);
}));

test("mail.composer.recipients.set replaces only the lists it is given", () => withApp(async ({ app, screen }) => {
  await app.composeNewMail({}); await screen.settle(5);
  await app.composerRecipients({ to: ["x@example.org"], cc: ["y@example.org"] });
  await app.composerRecipients({ to: ["z@example.org"] });
  assert.deepEqual([screen.pills("to"), screen.pills("cc")], [["z@example.org"], ["y@example.org"]]);
}));

test("mail.folder.open shows the folder; one that doesn't exist is refused and the list stays", () => withApp(async ({ app, store }) => {
  assert.equal((await app.openFolder({ folder: "sent" })).verification.passed, true);
  await assert.rejects(app.openFolder({ folder: "folder_none" }), { code: "INVALID_COMMAND_INPUT" });
  assert.equal(store.getState().activeFolder, "sent");
}));

test("mail.sync.now and mail.list.older answer with what the servers said", () => withApp(async ({ app, store }) => {
  store.syncNow = async () => ({ problems: [{ account: "Me", reason: "no connection" }] });
  assert.equal((await app.syncMail({})).result.problems.length, 1);
  store.loadMoreMessages = async () => ({ added: 2, done: true, problems: [] });
  assert.deepEqual((await app.olderMail({})).result, { added: 2, done: true, problems: [] });
}));

test("mail.message.save and mail.attachment.save give the file's place, and a failure is a failure", () => {
  let answer = { path: "/home/me/Downloads/x" };
  return withApp(async ({ app, store }) => {
    await store.openMessage("a");
    assert.equal((await app.saveMail({})).result.path, answer.path);
    assert.equal((await app.saveFile({ messageId: "a", index: 0 })).result.path, answer.path);
    await assert.rejects(app.saveFile({ messageId: "a", index: 5 }), { code: "INVALID_COMMAND_INPUT" });
    answer = null;
    await assert.rejects(app.saveMail({}), { code: "CONTROL_NOT_ACTIONABLE" });
    await assert.rejects(app.saveFile({ messageId: "a", index: 0 }), { code: "CONTROL_NOT_ACTIONABLE" });
  }, { answer: method => { if (!["MailRpc.saveMail", "MailRpc.saveAttachment"].includes(method)) return undefined; if (!answer) throw new Error("No space"); return answer; } });
});

test("mail.conversation.print opens the print window with the open conversation, and only then", () => withApp(async ({ app, store }) => {
  const pages = []; app._printPreview = page => pages.push(page.innerHTML);
  await assert.rejects(app.printMail({}));
  await store.openMessage("a");
  assert.equal((await app.printMail({})).result.printWindowOpened, true);
  assert.match(pages[0], /About a[\s\S]*Text of a/u);
}));

test("mail.rules.open and mail.settings.open open their dialogs; without a mail or an account they say so", () => withApp(async ({ app, store }) => {
  const opened = [];
  app.rulesDialog = { isOpen: false, destroy() {}, open: async rule => { opened.push(rule); app.rulesDialog.isOpen = true; } };
  app.settingsDialog = { isOpen: false, destroy() {}, open: account => { app.settingsDialog.isOpen = Boolean(account); return Boolean(account); } };
  await assert.rejects(app.openRules({ fromOpenMail: true }), { code: "CONTROL_NOT_ACTIONABLE" });
  await store.openMessage("a"); await app.openRules({ fromOpenMail: true });
  assert.deepEqual(opened, [{ match: { from: "bob@example.org" } }]);
  store.setState({ activeAccountId: null });
  await assert.rejects(app.openSettings({}), { code: "CONTROL_NOT_ACTIONABLE" });
  store.setState({ activeAccountId: "acc_1" });
  assert.equal((await app.openSettings({})).verification.passed, true);
}));

test("mail.send.undo works only while the mail can still be taken back", () => withApp(async ({ app, store }) => {
  await assert.rejects(app.undoSend({}));
  let possible = true;
  store.undoSend = async () => { if (possible) store.openComposer({ subject: "Back" }); return possible; };
  store.setState({ actionReport: { notice: "Sending", undo: true } });
  assert.deepEqual((await app.undoSend({})).result, { undone: true, sent: false });
  possible = false;
  store.setState({ actionReport: { notice: "Sending", undo: true } });
  await assert.rejects(app.undoSend({}), { code: "CONTROL_NOT_ACTIONABLE" });
}));

test("every job has a host check and a live check, and the live scripts know it", async () => {
  const read = file => readFile(new URL(file, import.meta.url), "utf8");
  const plan = JSON.parse(await read("./qualification.json"));
  const jobs = plan.operationInventory.jobs.map(job => job.id).sort(), checks = kind => plan.qualification.checks.filter(check => check.kind === kind);
  assert.deepEqual([...new Set(checks("host").flatMap(check => check.jobs))].sort(), jobs);
  assert.deepEqual([...new Set(checks("live").flatMap(check => check.jobs))].sort(), jobs);
  for (const check of checks("live")) {
    // Read, not imported: the script's libraries are only beside it on the system it runs on.
    // The one for failures and reopening adds to the others and names its jobs case by case, and so does the one by hand.
    const script = await read(`../../../../../${check.files.find(file => file.endsWith(".live.mjs"))}`);
    if (script.includes('"tests/qualification.json"')) continue; // the scripts for all apps read their jobs from this file
    const list = /export const JOBS = (\[[^\]]*\]);/u.exec(script)?.[1];
    if (list) assert.deepEqual(JSON.parse(list), check.jobs, check.id);
    else if (check.id === "live-hands") assert.deepEqual(check.jobs.filter(job => !script.includes(`"${job}"`)), [], check.id);
    else assert.equal(check.id, "failure-reopen");
  }
});
