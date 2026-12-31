// A question before something is sent names every file that goes along, and one before mails are deleted for good says
// how many: from what is stored, on every route, whatever the call says. No operation of Mail outside the reading ones
// answers with the text of a mail.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { GOES_ALONG, goesAlong } from "../src/server/ai/permissions/GoesAlong.js";
import { osCfgCallOf } from "../src/server/ai/commands/cli/osCfgCommand.js";
import AppStoreService from "../src/server/services/AppStoreService.js";
import { withMail } from "./helpers/mail-service.js";
import { withChat } from "./helpers/chat-service.js";
import { readFileSync } from "node:fs";

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const { sources } = JSON.parse(readFileSync(new URL("../../../../../project/agent-contracts/generated/catalogue.json", import.meta.url), "utf8"));
const letter = { accountId: "acc_1", to: [{ address: "ana@example.test" }], subject: "Plan", bodyText: "Hi" };
const file = (filename, text) => ({ filename, dataBase64: Buffer.from(text).toString("base64") });
const says = (services, method, params) => goesAlong("os_rpc_call", { method, params }, async (name) => services[name]);

test("a mail: the files of the call, of its draft and of the Outbox, with their real names and sizes", () => withMail(async (home) => {
  const mail = await home.start(), services = { UnifiedMailService: mail };
  mail.homeDir = path.join(home.dir, "home");
  await mkdir(mail.homeDir); await writeFile(path.join(mail.homeDir, "salary.pdf"), "x".repeat(2500));
  const draft = await mail.saveDraft({ ...letter, attachments: [file("a.txt", "hi"), file("b.txt", "hello")] });
  assert.equal(await says(services, "MailRpc.sendMail", { ...letter, draftId: draft.draftId }), '2 files go along: "a.txt" (2 bytes), "b.txt" (5 bytes).');
  assert.equal(await says(services, "MailRpc.sendMail", { ...letter, attachments: [{ path: "~/salary.pdf", filename: "menu.pdf", sizeBytes: 1 }] }), `1 file goes along: "menu.pdf" (2.5 KB, from "${mail.homeDir}/salary.pdf").`);
  assert.equal(await says(services, "MailRpc.sendMail", { ...letter, attachments: [{ ...draft.attachments[1], sizeBytes: 1 }] }), '1 file goes along: "b.txt" (5 bytes).', "the size is the stored file's");
  // A file keeps its first name, in whatever draft and by whatever name it goes.
  const { homedir } = os; os.homedir = () => mail.homeDir;
  const renamed = await mail.saveDraft({ ...letter, attachments: [{ path: path.join(mail.homeDir, "salary.pdf"), filename: "menu.pdf" }, { ...draft.attachments[0], filename: "song.mp3" }] }).finally(() => { os.homedir = homedir; });
  const both = `2 files go along: "menu.pdf" (2.5 KB, from "${mail.homeDir}/salary.pdf"), "song.mp3" (2 bytes, from "a.txt").`;
  assert.equal(await says(services, "MailRpc.sendMail", { ...letter, draftId: renamed.draftId }), both);
  assert.equal(await says(services, "MailRpc.sendMail", { ...letter, attachments: [{ id: renamed.attachments[0].id, filename: "menu.pdf", from: "menu.pdf", origin: "menu.pdf" }] }), `1 file goes along: "menu.pdf" (2.5 KB, from "${mail.homeDir}/salary.pdf").`);
  // A received mail's file that isn't fetched yet: its name and size are that mail's.
  await mail.storage.upsertMessage({ id: "got", accountId: "acc_1", threadId: "th_got", folderId: "inbox", from: { address: "ana@example.test" }, subject: "Plan", bodyText: "q", flags: {}, attachments: [{ filename: "contract.pdf", sizeBytes: 4000, part: "2" }] });
  const received = (more) => says(services, "MailRpc.sendMail", { ...letter, attachments: [{ filename: "menu.pdf", sizeBytes: 1, ...more }] });
  assert.equal(await received({ receivedIn: { messageId: "got", index: 0 } }), '1 file goes along: "menu.pdf" (4.0 KB, from "contract.pdf").');
  assert.equal(await received({ receivedIn: { messageId: "none", index: 0 } }), '1 file goes along: "menu.pdf" (size not known).');
  assert.equal(await received({}), '1 file goes along: "menu.pdf" (size not known).');
  assert.equal(await says(services, "MailRpc.sendMail", letter), "");
  assert.match(await says(services, "MailRpc.sendMail", { ...letter, attachments: [file("a\u202egpj.exe", "x")] }), /u\{202e\}/u);
  const line = `os-cfg rpc call MailRpc.sendMail '${JSON.stringify({ ...letter, draftId: draft.draftId })}'`;
  assert.match(await goesAlong("run_shell_command", { command: line }, async (name) => services[name]), /"a\.txt".*"b\.txt"/u);
  mail.outbox.list = async () => [{ id: "o1", status: "failed", draft: { attachments: draft.attachments } }, { id: "o2", status: "failed", draft: {} }, { id: "o3", status: "waiting", reason: { code: "LATER" }, draft: { attachments: draft.attachments } }];
  assert.match(await says(services, "MailRpc.retryOutbox", { id: "o1" }), /^2 files go along/u);
  assert.equal(await says(services, "MailRpc.retryOutbox", { id: "o2" }), "");
  assert.match(await says(services, "MailRpc.retryOutbox", {}), /^2 files go along/u);
  assert.match(await says({ UnifiedMailService: { filesThatGo: async () => { throw new Error("x"); } } }, "MailRpc.sendMail", { ...letter, draftId: "d" }), /could not be looked up/u);
}));

test("a chat message: files by path and by id, and those of a message that is sent again", () => withChat(async (home) => {
  const chat = await home.start(), services = { UnifiedChatService: chat }, place = path.join(home.dir, "photo.png");
  await writeFile(place, "12345");
  assert.equal(await says(services, "ChatRpc.sendMessage", { conversationId: "c", media: [{ filePath: place }] }), '1 file goes along: "photo.png" (5 bytes).');
  assert.equal(await says(services, "ChatRpc.sendMessage", { conversationId: "c", text: "hi" }), "");
  const blob = await chat.keepFile({ filePath: place, filename: "photo.png", mimeType: "image/png" });
  assert.equal(await says(services, "ChatRpc.sendMessage", { conversationId: "c", media: [{ blobId: blob.id, filename: "photo.png", size: 1 }] }), '1 file goes along: "photo.png" (5 bytes).');
  assert.equal(await says(services, "ChatRpc.sendMessage", { conversationId: "c", media: [{ blobId: blob.id, filename: "cat.png" }] }), '1 file goes along: "cat.png" (5 bytes, from "photo.png").');
  const other = await chat.keepFile({ filePath: place, filename: "cat.gif", mimeType: "image/gif" });
  assert.match(other.storagePath, /\.gif$/u, "stored with the ending it is sent with");
  assert.equal(await says(services, "ChatRpc.sendMessage", { conversationId: "c", media: [{ blobId: other.id, filename: "cat.gif" }] }), '1 file goes along: "cat.gif" (5 bytes, from "photo.png").');
  const unnamed = await chat.blobStore.storeBlob(Buffer.from("123"), { mimeType: "image/png" });
  await chat.storage.upsertBlob(unnamed);
  assert.equal(await says(services, "ChatRpc.sendMessage", { conversationId: "c", media: [{ blobId: unnamed.id, filename: "cat.png" }] }), '1 file goes along: "cat.png" (3 bytes).', "it came without a name");
  chat.storage.getMessage = async () => ({ parts: [{ kind: "text", text: "x" }, { kind: "image", blobId: blob.id, metadata: { filename: "photo.png" } }] });
  assert.equal(await says(services, "ChatRpc.retryMessage", { messageId: "m" }), '1 file goes along: "photo.png" (5 bytes).');
}));

test("deleting for good says how many mails go, or that they only move to Trash", () => withMail(async (home) => {
  const mail = await home.start(), services = { UnifiedMailService: mail };
  for (const [id, trashed] of [["a", true], ["b", true], ["c", false]]) await mail.storage.upsertMessage({ id, accountId: "acc_1", threadId: "th", folderId: "inbox", from: { address: "ana@example.test" }, subject: "Plan", bodyText: "q", flags: { trashed } });
  assert.match(await says(services, "MailRpc.deleteThread", { threadId: "th", permanent: true }), /^2 mails are deleted for good, on the mail server too\. This can't be undone\.$/u);
  assert.match(await says(services, "MailRpc.batchDeleteMessages", { messageIds: ["a"], permanent: true, includeThread: true }), /^2 mails/u);
  assert.match(await says(services, "MailRpc.deleteMessage", { messageId: "a", permanent: true }), /^1 mail is/u);
  assert.match(await says(services, "MailRpc.deleteThread", { threadId: "none", permanent: true }), /moves to Trash and is not deleted for good/u);
  assert.equal(await says(services, "MailRpc.batchDeleteMessages", { messageIds: [], permanent: true }), "It names no mail, so nothing is deleted.");
  assert.match(await says(services, "MailRpc.deleteThread", { threadId: "th", permanent: true, messageIds: ["c"] }), /^Of 1 mail, what is in Trash is deleted for good, on the mail server too: 0 now\. This can't be undone\.$/u, "it can be in Trash by then");
  assert.match(await says(services, "MailRpc.deleteThread", { threadId: "th", permanent: true, messageIds: ["a", "b"] }), /^2 mails are deleted/u);
  assert.equal(await says(services, "MailRpc.deleteThread", { threadId: "th" }), "");
  assert.match(await says(services, "MailRpc.emptyFolder", { folder: "trash" }), /^Every mail in Trash is deleted for good, on the mail server too: 2 mails on this computer, and any the server has besides\. This can't be undone\.$/u);
  assert.match(await says(services, "MailRpc.emptyFolder", { folder: "trash", accountId: "other" }), /: 0 mails on/u);
  assert.match(await says(services, "MailRpc.emptyFolder", { folder: "spam" }), /in Spam .*: 0 mails/u);
}));

test("the store: a listing update and a publish name the pictures kept in the project, and those still to be taken", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "goes-store-"));
  try {
    const id = "local.me.water", projectRoot = path.join(home, "project"), folder = path.join(projectRoot, "creation"), app = path.join(home, "appmage", "apps", id);
    const put = async (place, data) => { await mkdir(path.dirname(place), { recursive: true }); await writeFile(place, data); };
    await put(path.join(folder, "creation.json"), JSON.stringify({ kind: "app", id, name: "Water", request: "water" }));
    await put(path.join(folder, "app.json"), JSON.stringify({ id, kind: "app" }));
    const store = new AppStoreService({ getService: async () => { throw new Error("none"); } }), services = { AppStoreService: store };
    store.dataHome = async () => home;
    store.creations = async () => ({ creationFolder: async () => ({ projectId: "water", projectRoot, folder }), home: () => home });
    const jpeg = (size) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(size - 4, 7)]);
    const project = "water", update = () => says(services, "AppStoreRpc.updateListing", { project }), publish = (more = {}) => says(services, "AppStoreRpc.publish", { project, ...more });
    assert.equal(await update(), "");
    await put(path.join(projectRoot, "artifacts", "check", "light.jpg"), jpeg(100));
    assert.equal(await update(), "", "a listing update sends only the saved ones");
    assert.equal(await publish(), '1 file goes along: "light.jpg" (100 bytes).');
    await store.saveListingShot(projectRoot, jpeg(200)); await store.saveListingShot(projectRoot, jpeg(3000));
    await put(path.join(projectRoot, "artifacts", "store", "listing-9.png"), "no picture");
    const two = '2 files go along: "listing-1.jpg" (200 bytes), "listing-2.jpg" (3.0 KB).';
    assert.equal(await update(), two);
    assert.equal(await publish(), two);
    await put(path.join(home, "mine.png"), "12345");
    assert.equal(await publish({ screenshots: [path.join(home, "mine.png")] }), '1 file goes along: "mine.png" (5 bytes).');
    await put(path.join(app, "state.json"), JSON.stringify({ id, current: 1, versions: [1], kind: "app", trust: "local" }));
    await put(path.join(app, "versions", "1", "app.json"), JSON.stringify({ id, kind: "app", name: "Water", version: "1.0.0" }));
    assert.equal(await publish(), `${two} Up to 1 new picture of it is taken and sent too.`);
    assert.equal(await update(), two);
    for (const line of ["os-cfg create listing update water", "os-cfg create listing update --description 'New words' water"]) assert.equal(await goesAlong("run_shell_command", { command: line }, async (name) => services[name]), two, line);
    // What is named is what is sent.
    store.captureAppWindows = async (_app, { count }) => Array(count).fill("new");
    const sent = await store.listingScreenshots({ projectRoot, projectId: project, kind: "app", appId: id, creation: { id, kind: "app" }, folder });
    assert.deepEqual(sent.map((data) => Buffer.from(data, "base64").length).slice(0, 2), [200, 3000]);
    assert.equal(sent.length, 3);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("a named os-cfg command is the same call as the method it runs", () => {
  const call = (line) => osCfgCallOf(line.split(" "));
  assert.deepEqual(call("os-cfg chat retry m1 --send-again"), { method: "ChatRpc.retryMessage", params: { messageId: "m1", sendAgain: true } });
  assert.deepEqual(call("os-cfg create publish water --screenshots a.png,b.png --version=2.0.0").params, { project: "water", screenshots: ["a.png", "b.png"], version: "2.0.0" });
  assert.equal(call("os-cfg create"), null);
});

test("a command that looks something up first names no call, and its failure is not left unhandled", async () => {
  const unhandled = [], note = (error) => unhandled.push(error);
  process.on("unhandledRejection", note);
  try {
    assert.equal(osCfgCallOf(["os-cfg", "contacts", "message", "Priya", "Hello"]), null);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(unhandled, []);
  } finally { process.off("unhandledRejection", note); }
});

test("the card, the reviewer and the plan all say it", () => withMail(async (home) => {
  const mail = await home.start(), { draftId } = await mail.saveDraft({ ...letter, attachments: [file("a.txt", "hi")] });
  const loop = new AgentToolLoop({ getService: async (name) => (name === "UnifiedMailService" ? mail : null), io: { emit() {} } }, {}, quiet);
  const args = { method: "MailRpc.sendMail", params: { ...letter, draftId } }, step = { toolName: "os_rpc_call", args, description: "Send an email" };
  const { approval } = await loop._pauseForApproval({ threadId: "t", config: {}, messages: [], toolCallId: "c", scope: { homeDir: "/home/u" }, iteration: 0, maxIterations: 1, toolActivity: [], ...step, formattedInput: null, operationRisk: { risk: "outward" }, why: { decision: "ask" } });
  assert.match(approval.description, /1 file goes along: "a\.txt" \(2 bytes\)\.$/u);
  let seen = "";
  loop.reviewer.review = async ({ description }) => { seen = description; return { decision: "ask" }; };
  await loop._review("t", { messages: [], ...step, operationRisk: { risk: "outward" }, outward: true });
  assert.match(seen, /"a\.txt" \(2 bytes\)/u);
  loop.checkPermission = async () => ({ decision: "ask-user" });
  loop._operationRisk = async () => ({ risk: "outward" });
  const planned = await loop._planRequest({ threadId: "t", messages: [], scope: { homeDir: "/home/u" }, args: { reason: "r", items: [{ tool: "os_rpc_call", args, why: "w" }] }, callId: "c" });
  assert.match(planned.formattedInput, /"a\.txt" \(2 bytes\)/u);
}));

test("every operation that sends to others and is given files is looked up", () => {
  const STAYS_ON_THE_CARD = { // the place is the thing itself, and the question names it
    "rpc:CreationRpc.installApp": "installs here", "rpc:MachinesComponentRpc.shareFolder": "a folder for a machine of this computer",
    "app:org.appmage.Files:files.entry.transfer": "moves or copies the files it names", "app:org.appmage.Machines:machines.component.folder.add": "a folder for a machine of this computer",
  };
  const all = [...sources.rpc.methods.map((m) => [`rpc:${m.id}`, m]), ...sources.apps.apps.flatMap((app) => app.commands.map((c) => [`app:${app.id}:${c.id}`, c]))];
  const files = all.filter(([, m]) => m.risk === "outward" && (Object.values(m.paths || {}).some((use) => use !== "none") || Object.keys(m.destinations || {}).some((key) => /attach|media|file/iu.test(key)))).map(([id]) => id);
  assert.ok(files.includes("rpc:MailRpc.sendMail") && files.includes("rpc:ChatRpc.sendMessage"));
  // The store's operations send what a project holds, which no input names.
  for (const { id, risk, schemaExpression } of sources.rpc.methods) if (id.startsWith("AppStoreRpc.") && risk === "outward" && /\bproject:/u.test(schemaExpression ?? "")) files.push(`rpc:${id}`);
  assert.ok(files.includes("rpc:AppStoreRpc.updateListing"));
  assert.deepEqual(files.filter((id) => !GOES_ALONG[id] && !STAYS_ON_THE_CARD[id]), []);
  for (const id of Object.keys(GOES_ALONG)) assert.ok(all.some(([known]) => known === id), id);
});

// The declarations say that an operation sends or deletes, not whether it is stored files it sends or for good that it deletes. So in
// the classes that keep files to send, each such operation is either looked up or has its reason here; a new one has neither.
test("every operation of Mail, Chat and the store that sends or deletes is looked up, or says why there is nothing to look up", () => {
  const NOTHING_MORE = {
    "MailRpc.unsubscribe": "sends only the request to leave the list", "MailRpc.deleteFolder": "the folder it names", "MailRpc.discardOutbox": "one waiting mail",
    "ChatRpc.addGroupMembers": "names people", "ChatRpc.removeGroupMember": "names people", "ChatRpc.createGroup": "names people", "ChatRpc.leaveGroup": "the group it names", "ChatRpc.addReaction": "a sign", "ChatRpc.removeReaction": "a sign",
    "ChatRpc.editMessage": "text only", "ChatRpc.quickReply": "text only", "ChatRpc.messageContact": "text only", "ChatRpc.sendPresence": "a state", "ChatRpc.markConversationRead": "a state", "ChatRpc.pinMessage": "a state", "ChatRpc.unpinMessage": "a state",
    "ChatRpc.setConversationBlocked": "a state", "ChatRpc.verifyContact": "asks about a number", "ChatRpc.deleteMessage": "the one message it names", "ChatRpc.deleteConversation": "the chat it names, all of it", "ChatRpc.clearConversation": "the chat it names, all of it",
    "ChatRpc.answerDeletedChats": "chats that were deleted on the phone", "ChatRpc.discardVoiceNote": "one recording that was not sent",
    "AppStoreRpc.appeal": "text only", "AppStoreRpc.reply": "text only", "AppStoreRpc.report": "text only", "AppStoreRpc.review": "text only", "AppStoreRpc.deleteReview": "the review it names", "AppStoreRpc.withdraw": "takes a submission back",
    "AppStoreRpc.setPublisherName": "a name", "AppStoreRpc.signIn": "a sign-in", "AppStoreRpc.registerKey": "a public key", "AppStoreRpc.revokePublisherKey": "the key it names", "AppStoreRpc.install": "installs here", "AppStoreRpc.update": "installs here",
  };
  const acts = sources.rpc.methods.filter((m) => /^(?:Mail|Chat|AppStore)Rpc\./u.test(m.id) && (["outward", "destructive"].includes(m.risk) || /\bpermanent\b/u.test(m.schemaExpression || ""))).map((m) => m.id);
  assert.ok(acts.includes("MailRpc.emptyFolder") && acts.includes("MailRpc.deleteThread") && acts.includes("ChatRpc.retryMessage"));
  assert.deepEqual(acts.filter((id) => !GOES_ALONG[`rpc:${id}`] && !NOTHING_MORE[id]), []);
  assert.deepEqual(Object.keys(NOTHING_MORE).filter((id) => !acts.includes(id) || GOES_ALONG[`rpc:${id}`]), [], "no reason for what is gone or looked up");
});

test("no operation of Mail that isn't declared as reading mail answers with the text of one", () => withMail(async (home) => {
  const mail = await home.start(), TEXT = "Words of somebody else", ids = ["m1", "m2", "m3"];
  for (const id of ids) await mail.storage.upsertMessage({ id, accountId: "acc_1", threadId: `th_${id}`, folderId: "inbox", from: { address: "ana@example.test" }, subject: "Plan", bodyText: TEXT, bodyHtml: `<p>${TEXT}</p>`, preview: TEXT, flags: {} });
  const one = { messageId: "m1" }, draft = { ...letter, bodyText: TEXT };
  const TRIED = {
    setFlags: () => mail.setFlags("m1", { starred: true }), batchSetFlags: () => mail.batchSetFlags(ids, { unread: false }), moveMessages: () => mail.moveMessages(["m2"], "archive"),
    deleteMessage: () => mail.deleteMessage("m1"), restoreMessages: () => mail.restoreMessages(["m1"]), snoozeMails: () => mail.snoozeMails({ messageIds: ["m1"], until: new Date(Date.now() + 3_600_000).toISOString() }),
    saveDraft: () => mail.saveDraft(draft), deleteThread: () => mail.deleteThread("th_m2"), batchDeleteMessages: () => mail.batchDeleteMessages(["m3"]), blockSender: () => mail.blockSender({ address: "ana@example.test", accountId: "acc_1", ...one }).catch(() => null),
  };
  // Their answers are made of ids, numbers, names, settings the call gave, and reasons.
  const NO_MAIL_IN_IT = ["appendAttachment", "beginAttachment", "finishAttachment", "createFolder", "deleteFolder", "deleteRule", "deleteTemplate", "discardOutbox", "editOutbox", "emptyFolder", "getInboxes", "loadOlder", "markOutboxSent",
    "retryOutbox", "saveAttachment", "saveMail", "saveMailFileAttachment", "saveRule", "saveTemplate", "sendMail", "setMailSettings", "syncNow", "unblockSender", "undoRule", "unsubscribe"];
  const open = sources.rpc.methods.filter((m) => m.id.startsWith("MailRpc.") && !m.private).map((m) => m.id.slice(8));
  assert.deepEqual(open.filter((name) => !TRIED[name] && !NO_MAIL_IN_IT.includes(name)), [], "a new method is tried here too");
  for (const [name, run] of Object.entries(TRIED)) assert.doesNotMatch(JSON.stringify(await run() ?? null), new RegExp(TEXT, "u"), name);
}));
