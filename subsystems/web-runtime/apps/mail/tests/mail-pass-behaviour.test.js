// Mail docs/usage.md, "Expected behaviour": M1, M5-M7 (selection, keyboard, honest bulk results) and
// S1-S5 (untrusted mail). Each test names the rule it checks.
import test from "node:test";
import assert from "node:assert/strict";
import { MailStateStore } from "../src/client/MailStateStore.js";
import { MailMessageList } from "../src/client/components/MailMessageList.js";
import { MailDetailPane } from "../src/client/components/MailDetailPane.js";
import { OsMailApp } from "../src/client/components/OsMailApp.js";
import { mailLinkAction, safeAttachmentName, safeMimeType, previewText, esc } from "../src/client/mailSafety.js";

const EVIL = `<img src=x onerror="document.title='XSS'">`;
const rows = () => [
  { id: "r1", threadId: "t1", subject: "First", flags: { unread: true }, from: { name: "A", address: "a@example.com" } },
  { id: "r2", threadId: "t2", subject: EVIL, flags: {}, from: { name: `<b onmouseover=alert(1)>Eve</b>`, address: "e@example.com" }, snippet: "<script>x()</script>" },
  { id: "r3", threadId: "t3", subject: "Third", flags: {}, from: { name: "C", address: "c@example.com" } }
];

function storeWith(rpcImpl) {
  const store = new MailStateStore(null);
  const sent = [];
  store.rpc = async (method, args) => { sent.push([method, args]); return rpcImpl(method, args, store); };
  store.setState({ messages: rows(), selectedMessageId: "r1", selectedMessage: rows()[0] });
  return { store, sent };
}
const listAfter = (ids) => rows().filter(r => ids.includes(r.id));

test("M1/M7: archive sends whole conversations, names the failed message and keeps it selected", async () => {
  const { store, sent } = storeWith((method) => {
    if (method === "MailRpc.moveMessages") return { success: false, moved: ["r1", "r1-older"], localOnly: [], failed: [{ id: "r3", threadId: "t3", subject: "Third", error: "Requested entity was not found." }] };
    if (method === "MailRpc.getMessages") return listAfter(["r2", "r3"]);
    return [];
  });
  store.setState({ selectedMessageIds: new Set(["r1", "r3"]) });
  const report = await store.archiveSelectedMessages();
  const move = sent.find(([m]) => m === "MailRpc.moveMessages")[1];
  assert.deepEqual(move, { messageIds: ["r1", "r3"], targetFolderId: "archive", includeThread: true });
  assert.equal(report.okCount, 1);
  assert.equal(report.total, 2);
  const state = store.getState();
  assert.deepEqual(state.actionReport.failed.map(f => f.subject), ["Third"]);
  assert.deepEqual([...state.selectedMessageIds], ["r3"], "the failed conversation stays selected for a retry");
  assert.deepEqual(state.messages.map(m => m.id), ["r2", "r3"], "the list is the backend's list again: no stale archived row");
});

test("M4: a local-only change is reported, never silently treated as a server change", async () => {
  const { store } = storeWith((method) => method === "MailRpc.moveMessages" ? { success: true, moved: [], localOnly: ["r1"], failed: [] } : listAfter(["r2", "r3"]));
  const report = await store.moveMessages(["r1"], "archive");
  assert.equal(report.localOnly, 1);
  assert.equal(store.getState().actionReport.localOnly, 1);
});

test("M5: select all, none and the partial state; mark read acts on conversations through one batch call", async () => {
  const { store, sent } = storeWith((method) => method === "MailRpc.batchSetFlags" ? { success: true, updated: ["r1", "r2"], failed: [], localOnly: [] } : rows());
  store.toggleSelectAll();
  assert.equal(store.getState().selectedMessageIds.size, 3);
  store.toggleSelectAll();
  assert.equal(store.getState().selectedMessageIds.size, 0);
  store.toggleMessageSelection("r1", true); store.toggleMessageSelection("r1", true);
  assert.deepEqual([...store.getState().selectedMessageIds], ["r1"], "a checked checkbox sets, it does not toggle");
  store.toggleMessageSelection("r2");
  await store.markSelectedAsRead(true);
  const batches = sent.filter(([m]) => m === "MailRpc.batchSetFlags");
  assert.equal(batches.length, 1);
  assert.deepEqual(batches[0][1], { messageIds: ["r1", "r2"], flags: { unread: false }, includeThread: true });
  assert.equal(store.getState().actionReport, null);
});

test("M5/S1: the list renders headers as text and shows a select-all checkbox state", () => {
  const els = {};
  const el = (id) => (els[id] ||= { innerHTML: "", textContent: "", style: {}, checked: false, indeterminate: false, querySelectorAll: () => [], querySelector: () => null, addEventListener() {}, setAttribute() {} });
  const list = Object.create(MailMessageList.prototype);
  list.store = { dismissActionReport() {} };
  list.container = { querySelector: (sel) => el(sel), querySelectorAll: () => [] };
  const state = { messages: rows(), selectedMessageId: "r1", selectedMessageIds: new Set(["r1"]), accounts: [{}], activeFolder: "all-inboxes",
    actionReport: { action: "archive", okCount: 0, total: 1, failed: [{ id: "r2", subject: EVIL, error: "<i>no</i>" }], localOnly: 0 } };
  list._renderMessages(state);
  list._updateBulkToolbar(state);
  const html = els["#messages-scroll-area"].innerHTML;
  assert.ok(!html.includes("<img src=x"), "a subject is never markup");
  assert.ok(!html.includes("<b onmouseover"), "a sender name is never markup");
  assert.ok(!html.includes("<script>"), "a preview is never markup");
  assert.ok(html.includes("&lt;img src=x onerror="));
  assert.equal(els["#mail-select-all"].indeterminate, true);
  assert.equal(els["#mail-select-all"].checked, false);
  assert.equal(els["#mail-bulk-buttons"].style.display, "flex");
  const report = els["#mail-action-report"].innerHTML;
  assert.ok(report.includes("&lt;img src=x") && !report.includes("<i>no</i>"), "the failure report names the subject as text");
});

test("M6: Ctrl+A selects all, x toggles the open conversation, Escape clears, Shift+U marks unread", async () => {
  const priorWindow = globalThis.window;
  globalThis.window = new EventTarget();
  try {
    const app = Object.create(OsMailApp.prototype);
    const { store, sent } = storeWith(() => ({ success: true, updated: [], failed: [], localOnly: [] }));
    store.refreshMessages = async () => {};
    app.store = store;
    app._bindGlobalKeybindings();
    const press = (key, mods = {}) => { const e = new Event("keydown", { cancelable: true }); Object.defineProperty(e, "key", { value: key }); for (const [k, v] of Object.entries(mods)) Object.defineProperty(e, k, { value: v }); window.dispatchEvent(e); return e; };
    assert.equal(press("a", { ctrlKey: true }).defaultPrevented, true);
    assert.equal(store.getState().selectedMessageIds.size, 3);
    press("Escape");
    assert.equal(store.getState().selectedMessageIds.size, 0);
    press("x");
    assert.deepEqual([...store.getState().selectedMessageIds], ["r1"]);
    press("U", { shiftKey: true });
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual(sent.find(([m]) => m === "MailRpc.batchSetFlags")?.[1]?.flags, { unread: true });
    window.removeEventListener("keydown", app._mailKeydown);
  } finally { globalThis.window = priorWindow; }
});

test("S2/S3: the mail frame runs no script and blocks remote loads until images are allowed", () => {
  const pane = Object.create(MailDetailPane.prototype);
  const blocked = pane._buildIframeDoc("m1", `<p style="background:url(https://t.example/p.gif)">hi</p><img srcset="https://t.example/a.png 1x">`, "", "dark", false);
  assert.match(blocked, /http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'none'; form-action 'none'; img-src data: cid:;/u);
  assert.ok(!/<script/iu.test(blocked.replace(/<p[^]*$/u, "")), "the frame document adds no script of its own");
  const allowed = pane._buildIframeDoc("m1", "<p>hi</p>", "", "dark", true);
  assert.match(allowed, /img-src data: cid: https: http:/u);
  const plain = pane._buildIframeDoc("m1", "", "a <b>not bold</b>", "dark", false);
  assert.ok(plain.includes("a &lt;b&gt;not bold&lt;/b&gt;"), "a plain-text body is text");
});

test("S4: only web pages and mail addresses leave a mail; other schemes do nothing", () => {
  assert.deepEqual(mailLinkAction("https://example.com/a?b=1"), { kind: "browser", url: "https://example.com/a?b=1" });
  assert.deepEqual(mailLinkAction("mailto:x@example.com"), { kind: "compose", to: ["x@example.com"] });
  for (const bad of ["javascript:alert(1)", "file:///etc/passwd", "data:text/html,<b>", "about:blank", "not a url"]) assert.equal(mailLinkAction(bad).kind, "ignore", bad);
});

test("S5: attachment names are base names only and types are well formed", () => {
  assert.equal(safeAttachmentName("../../.bashrc"), "bashrc");
  assert.equal(safeAttachmentName("C:\\Users\\x\\evil.exe"), "evil.exe");
  assert.equal(safeAttachmentName("re\u0000port\n.pdf"), "report.pdf");
  assert.equal(safeAttachmentName("..."), "attachment");
  assert.equal(safeAttachmentName(undefined), "attachment");
  assert.equal(safeMimeType("application/pdf"), "application/pdf");
  assert.equal(safeMimeType("text/html;base64,PHNjcmlwdD4="), "application/octet-stream");
});

test("S1: an HTML-encoded provider preview shows its text once, and decoding never makes markup", () => {
  assert.equal(previewText("Before tomorrow&#39;s review &amp; notes"), "Before tomorrow's review & notes");
  assert.equal(esc(previewText("&lt;script&gt;x()&lt;/script&gt;")), "&lt;script&gt;x()&lt;/script&gt;");
  assert.equal(previewText("&bogus; &#0;"), "&bogus; &#0;");
});

test("S1: a draft that quotes a stranger's mail opens without anything active in it", async () => {
  const { activeMarkup, HOSTILE, withRenderer } = await import("../../system-ui-server/tests/helpers/untrusted-text.js");
  const { MailComposerModal } = await import("../src/client/components/MailComposerModal.js");
  const container = { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };
  const composer = Object.assign(Object.create(MailComposerModal.prototype), { container, _bindEvents() {}, _initEditor() {}, store: { getState: () => ({}) } });
  composer._buildFullDom({ to: [{ name: EVIL, address: `x"><img src=x onerror=1>@e.example` }], subject: EVIL, attachments: [{ name: EVIL, size: 1 }], bodyHtml: HOSTILE }, "full", [{ id: `"><img src=x onerror=1>`, email: EVIL }]);
  assert.deepEqual(activeMarkup(container.innerHTML, { ours: ["svg", "input"] }), []);
  assert.ok(!container.innerHTML.includes("<img"));
  // The body goes through the shared sanitiser, never straight into the editor.
  const editor = { removeAttribute() {} };
  let content;
  Object.assign(composer, { isRendered: true, container: { querySelector: () => editor } });
  await withRenderer(() => composer._mountTipTapEditor({ bodyHtml: HOSTILE }, () => {}), {
    TipTap: { StarterKit: {}, Editor: class { constructor(options) { content = options.content; } } },
    DOMPurify: { addHook() {}, removeHook() {}, sanitize: (html, limits) => { assert.equal(html, HOSTILE); assert.ok(!limits.ALLOWED_TAGS.includes("img")); return "<p>clean</p>"; } },
  });
  assert.equal(content, "<p>clean</p>");
});
