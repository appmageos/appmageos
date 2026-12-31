// The Assistant's window, the everyday jobs with its conversations as a person does them: open, rename, pin and
// archive, filter, search, new chat, show and hide the list, clear, delete; and the pill's type box.
// Each result is read from the conversations' database, not from the window. Two conversations of this script's
// own are written there first, so nothing is asked of a model and nothing costs money; they are taken out again.
// Run: just test-apps-live --instance <n> --app org.appmage.Agent
import assert from "node:assert/strict";
import { readdir, readFile, stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { Database } from "bun:sqlite";
import { LiveApp } from "./live-app.mjs";
import { semanticResult } from "./appmage-live-lib.mjs";

const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Agent", name: "Assistant" });
await app.rpc("AiAgentRpc.listThreads"); // the server makes its database on first use

const { home } = await app.rpc("FileManagerRpc.getUserDirectories");
const isFile = (file) => stat(file).then((info) => info.isFile(), () => false);
let database;
for (const base of [`/var/lib/appmage/users/${app.uid}/config`, path.join(home, ".config")]) {
  const file = path.join(base, "desktop-config/ai-agent/threads.db");
  if (!database && await isFile(file)) database = file;
}
assert.ok(database, "The Assistant's conversations are not where this script looks for them");

/** One look into the store, or one change of our own rows, with its own short connection. */
const store = (sql, params = [], readonly = true) => {
  const db = new Database(database, readonly ? { readonly: true } : { readwrite: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    return readonly ? db.query(sql).all(...params) : db.query(sql).run(...params);
  } finally { db.close(); }
};
const mark = randomUUID().slice(0, 8);
const WORD = `kingfisher${mark}`; // only our own message holds it
const LETTER = `live-${mark}-letter`, TRIP = `live-${mark}-trip`, ids = [LETTER, TRIP];
const row = (id) => store("SELECT * FROM threads WHERE thread_id = ?", [id])[0];
const messages = (id) => store("SELECT role, content FROM messages WHERE thread_id = ? ORDER BY seq", [id]);

app.cleanup(async () => {
  for (const id of ids) if (row(id)) await app.rpc("AiAgentRpc.deleteThread", { threadId: id });
  assert.deepEqual(ids.filter((id) => row(id) || messages(id).length), [], "conversations of this script are left");
});
for (const [id, title, asked, told] of [
  [LETTER, `Letter ${mark}`, "How do I start a letter to Anna?", "Write: Dear Anna."],
  [TRIP, `Trip ${mark}`, `Which bird did we see, a ${WORD}?`, "Yes, by the river."],
]) {
  const now = Date.now();
  store("INSERT INTO threads (thread_id, title, created_at, updated_at) VALUES (?, ?, ?, ?)", [id, title, now, now], false);
  for (const [seq, message] of [{ role: "user", content: asked }, { role: "assistant", content: told }].entries()) {
    store("INSERT INTO messages (thread_id, seq, role, content, data, created_at) VALUES (?, ?, ?, ?, ?, ?)", [id, seq, message.role, message.content, JSON.stringify(message), now], false);
  }
}
// Without an AI account a sign-in card covers the window. Then this script connects one with a made-up key and pauses
// it at once: a paused account is never asked anything, so nothing leaves this computer.
const readiness = async () => (await app.rpc("AiAgentRpc.getAgentSettings"))?.readiness;
if ((await readiness())?.reason === "needs-account") {
  const label = `Made up ${mark}`;
  const made = await app.rpc("AccountRpc.addAccount", { providerId: "deepseek", label, credentials: { apiKey: `not-a-key-${mark}` }, agentAccess: { enabled: false } });
  app.cleanup(async () => {
    await app.rpc("AccountRpc.removeAccount", { accountId: made.id });
    assert.ok(!JSON.stringify(await app.rpc("AccountRpc.listAccounts")).includes(label), "the made-up account is left");
  });
  try {
    await app.rpc("AccountRpc.pauseAccount", { accountId: made.id });
    await app.until(async () => (await readiness())?.reason !== "needs-account", "The window still wants an account");
  } catch (error) { await app.finish(); throw error; }
}
const others = () => store("SELECT thread_id, title, pinned, starred, archived FROM threads WHERE thread_id NOT IN (?, ?) ORDER BY thread_id", ids);
const messageCount = () => store("SELECT thread_id, COUNT(*) AS n FROM messages WHERE thread_id NOT IN (?, ?) GROUP BY thread_id ORDER BY thread_id", ids);
const before = { others: others(), messages: messageCount() };

const item = (id) => `.aga-sidebar-item[data-thread-id=${JSON.stringify(id)}]`;
const RENAME = ".aga-sidebar-rename-input", SEARCH = ".aga-sidebar-search";
const menu = (id, action) => app.person([
  { action: "click", selector: `${item(id)} .aga-sidebar-item-menu-btn` },
  { action: "wait", selector: `.aga-sidebar-item-menu [data-action="${action}"]`, state: "visible" },
  { action: "click", selector: `.aga-sidebar-item-menu [data-action="${action}"]` },
]);
const answer = (which) => app.overlay([
  { action: "wait", selector: `.oud-actions [data-action="${which}"]`, state: "visible" },
  { action: "click", selector: `.oud-actions [data-action="${which}"]` },
]);
const filter = (id) => app.person([
  { action: "click", selector: ".aga-sidebar-filter-btn" },
  { action: "wait", selector: `.aga-sidebar-filter-opt[data-filter="${id}"]`, state: "visible" },
  { action: "click", selector: `.aga-sidebar-filter-opt[data-filter="${id}"]` },
]);
const shown = async () => (await app.person([{ action: "text", selector: ".aga-messages" }]))[0];
const rename = (value, key) => app.person([
  { action: "wait", selector: RENAME, state: "visible" }, { action: "type", selector: RENAME, value }, { action: "key", selector: RENAME, key },
  { action: "wait", selector: RENAME, state: "absent" },
]);
const titlebar = (id) => app.person([{ action: "click", selector: `[data-tb-item="${id}"] button` }]);
const view = async () => (await app.assistant("app.state.read", { id: "agent.state" })).value;

try {
  await app.test("Open an earlier conversation with a click", { job: ["thread-open", "history-read"], way: "person" }, async () => {
    await app.openFromLauncher();
    if (!(await view()).listShown) await titlebar("agent.list.set");
    await app.person([{ action: "wait", selector: item(LETTER), state: "visible" }, { action: "click", selector: item(LETTER) }]);
    await app.until(async () => (await shown()).includes("Dear Anna"), "The conversation's messages are not shown");
  });
  await app.test("Open a conversation by the Assistant", { job: ["thread-open", "history-read"], way: "assistant" }, async () => {
    await app.assistant("agent.thread.open", { threadId: TRIP });
    await app.until(async () => (await shown()).includes(WORD), "The conversation's messages are not shown");
    const page = await app.rpc("AiAgentRpc.getHistoryPage", { threadId: TRIP, limit: 10 });
    assert.deepEqual(page.messages.map((m) => m.content), messages(TRIP).map((m) => m.content));
  });
  await app.test("A conversation that is not there is refused, and the open one stays", { job: ["thread-open", "history-read"], way: "failure" }, async () => {
    await assert.rejects(app.assistant("agent.thread.open", { threadId: `live-${mark}-none` }));
    assert.equal((await view()).threadId, TRIP);
    assert.equal(row(`live-${mark}-none`), undefined, "no empty conversation is made");
  });

  await app.test("Rename from the conversation's menu", { job: "thread-rename", way: "person" }, async () => {
    await menu(LETTER, "rename");
    await rename(`Letter to Anna ${mark}`, "Enter");
    await app.until(() => row(LETTER).title === `Letter to Anna ${mark}`, "The new name is not stored");
  });
  await app.test("Rename by the Assistant gives the same", { job: "thread-rename", way: "assistant" }, async () => {
    await app.assistant("agent.thread.rename", { threadId: LETTER, title: `Letter ${mark}` });
    assert.equal(row(LETTER).title, `Letter ${mark}`);
  });
  await app.test("Escape while renaming keeps the old name", { job: "thread-rename", way: "failure" }, async () => {
    await menu(LETTER, "rename");
    await rename("Not this name", "Escape");
    await app.person([{ action: "sleep", ms: 1000 }]);
    assert.equal(row(LETTER).title, `Letter ${mark}`);
  });

  await app.test("Pin and archive from the menu", { job: "thread-mark", way: "person" }, async () => {
    await menu(LETTER, "pin");
    await app.until(() => row(LETTER).pinned === 1, "The pin is not stored");
    await menu(LETTER, "archive");
    await app.until(() => row(LETTER).archived === 1, "The archive mark is not stored");
    await app.person([{ action: "wait", selector: item(LETTER), state: "absent" }]);
  });
  await app.test("The Assistant takes it out of the archive and marks it with a star", { job: "thread-mark", way: "assistant" }, async () => {
    await app.assistant("agent.thread.mark", { threadId: LETTER, mark: "archived", on: false });
    await app.assistant("agent.thread.mark", { threadId: LETTER, mark: "starred", on: true });
    const now = row(LETTER);
    assert.deepEqual([now.archived, now.starred, now.pinned], [0, 1, 1]);
  });
  await app.test("Marking a conversation that is not there changes nothing", { job: "thread-mark", way: "failure" }, async () => {
    await assert.rejects(app.assistant("agent.thread.mark", { threadId: `live-${mark}-none`, mark: "pinned", on: true }));
    assert.equal(row(`live-${mark}-none`), undefined);
  });

  await app.test("Show only pinned conversations", { job: "sidebar-filter-set", way: "person" }, async () => {
    await filter("pinned");
    await app.person([{ action: "wait", selector: item(LETTER), state: "visible" }, { action: "wait", selector: item(TRIP), state: "absent" }]);
  });
  await app.test("The Assistant shows all conversations again", { job: "sidebar-filter-set", way: "assistant" }, async () => {
    await app.assistant("agent.sidebar.filter.set", { filter: "all" });
    await app.person([{ action: "wait", selector: item(LETTER), state: "visible" }, { action: "wait", selector: item(TRIP), state: "visible" }]);
  });
  await app.test("A filter by time without a time is refused, and the list stays", { job: "sidebar-filter-set", way: "failure" }, async () => {
    await assert.rejects(app.assistant("agent.sidebar.filter.set", { filter: "since" }));
    assert.equal((await view()).filter, "all");
  });

  await app.test("Search for a word in the messages", { job: "history-search", way: "person" }, async () => {
    await app.person([
      { action: "type", selector: SEARCH, value: WORD }, { action: "wait", selector: ".aga-sidebar-search-result", state: "visible", timeout: 15_000 },
      { action: "click", selector: ".aga-sidebar-search-result" },
    ]);
    await app.until(async () => (await view()).threadId === TRIP, "The found conversation did not open");
    await app.person([{ action: "click", selector: ".aga-sidebar-search-clear" }, { action: "wait", selector: item(LETTER), state: "visible" }]);
  });
  await app.test("The same search by the Assistant", { job: "history-search", way: "assistant" }, async () => {
    const found = JSON.stringify(await app.rpc("AiAgentRpc.searchThreadMessages", { query: WORD }));
    assert.ok(found.includes(TRIP) && !found.includes(LETTER), "only the conversation with the word is found");
  });
  await app.test("A search without a match shows no conversation", { job: "history-search", way: "failure" }, async () => {
    await app.person([
      { action: "type", selector: SEARCH, value: `nothing${mark}` }, { action: "wait", selector: item(LETTER), state: "absent" }, { action: "sleep", ms: 1000 },
      { action: "wait", selector: ".aga-sidebar-search-result", state: "absent" },
      { action: "click", selector: ".aga-sidebar-search-clear" }, { action: "wait", selector: item(LETTER), state: "visible" },
    ]);
  });

  await app.test("New chat with its button", { job: "thread-new", way: "person" }, async () => {
    await titlebar("agent.thread.new");
    await app.until(async () => { const now = await view(); return now.threadId !== TRIP && now.messageCount === 0; }, "No empty chat opened");
    assert.equal(messages(TRIP).length, 2, "the conversation before it keeps its messages");
  });
  await app.test("New chat by the Assistant", { job: "thread-new", way: "assistant" }, async () => {
    await app.assistant("agent.thread.open", { threadId: LETTER });
    const { threadId } = await app.assistant("agent.thread.new");
    assert.equal((await view()).threadId, threadId);
    assert.equal(row(threadId), undefined, "an empty chat is not stored before something is written");
  });
  await app.test("An input that a new chat doesn't know is refused", { job: "thread-new", way: "failure" }, async () => {
    const { threadId } = await view();
    await assert.rejects(app.assistant("agent.thread.new", { title: "x" }));
    assert.equal((await view()).threadId, threadId);
  });

  await app.test("Hide the conversation list with its button", { job: "list-set", way: "person" }, async () => {
    await titlebar("agent.list.set");
    await app.until(async () => !(await view()).listShown, "The list is still shown");
    await app.person([{ action: "eval", code: `const box = document.querySelector(".aga-sidebar")?.getBoundingClientRect(); if (box && box.width > 1 && box.right > 0 && box.left < innerWidth) throw new Error("The list can still be seen"); return true;` }]);
  });
  await app.test("The Assistant shows the list again", { job: "list-set", way: "assistant" }, async () => {
    await app.assistant("agent.list.set", { open: true });
    await app.person([{ action: "wait", selector: item(LETTER), state: "visible" }]);
  });
  await app.test("Showing the list without saying on or off is refused", { job: "list-set", way: "failure" }, async () => {
    await assert.rejects(app.assistant("agent.list.set", {}));
    assert.equal((await view()).listShown, true);
  });

  await app.test("Load the conversations again", { job: "reload", way: "assistant" }, async () => {
    assert.equal((await app.assistant("agent.reload")).loaded, true);
    assert.deepEqual((await view()).problems, []);
  });
  app.notRun("Try again after a failed load", { job: "reload", way: "person" }, "The button only shows after a failed load; this script doesn't break the server for it");
  app.notRun("Try again while the server still fails", { job: "reload", way: "failure" }, "This script doesn't break the server for it");

  await app.test("Cancel keeps a conversation, Delete deletes it with its messages", { job: "thread-delete", way: "person" }, async () => {
    await menu(LETTER, "delete");
    await answer("cancel");
    await app.person([{ action: "sleep", ms: 1000 }]);
    assert.equal(messages(LETTER).length, 2, "Cancel deleted messages");
    await menu(LETTER, "delete");
    await answer("confirm");
    await app.until(() => !row(LETTER) && !messages(LETTER).length, "The conversation is still stored");
    await app.person([{ action: "wait", selector: item(LETTER), state: "absent" }]);
    assert.equal(store("SELECT COUNT(*) AS n FROM messages_fts WHERE thread_id = ?", [LETTER])[0].n, 0, "its words can still be searched");
  });

  await app.test("After closing and opening, the list shows what is stored", { job: ["thread-open", "thread-rename", "thread-mark", "sidebar-filter-set", "thread-new", "list-set", "history-search", "history-read", "thread-delete"], way: "reopen" }, async () => {
    await app.assistant("agent.thread.rename", { threadId: TRIP, title: `Trip again ${mark}` });
    await app.close();
    await app.openFromLauncher();
    if (!(await view()).listShown) await titlebar("agent.list.set");
    await app.person([{ action: "wait", selector: item(TRIP), state: "visible" }, { action: "wait", selector: item(LETTER), state: "absent" }]);
    assert.ok((await app.person([{ action: "text", selector: `${item(TRIP)} .aga-sidebar-item-title` }]))[0].includes(`Trip again ${mark}`));
  });
  await app.test("Nothing of the person's own conversations changed", { job: ["thread-rename", "thread-mark", "thread-delete"], way: "failure" }, async () => {
    assert.deepEqual({ others: others(), messages: messageCount() }, before);
  });

  // The pill grows out of the panel's orb: another surface, with its own commands.
  const pill = async () => {
    const found = await app.cli(["ui", "resolve", "--surface", "shell:system_overlay", "--command", "agent.voice.close"]);
    return Object.fromEntries(["appId", "surfaceKind", "windowInstanceId", "controllerInstanceId", "generation", "surface"].filter((key) => found[key] !== undefined).map((key) => [key, found[key]]));
  };
  const say = async (command, input = {}) => {
    const target = await pill();
    return semanticResult(await app.cli(["ui", "semantic", JSON.stringify(target), "command", command, "--value", JSON.stringify(input)]), target, command).data;
  };
  await app.test("The Assistant opens the pill without voice, its type box, and closes both", { job: ["voice-type", "voice-close"], way: "assistant" }, async () => {
    app.cleanup(async () => { if ((await say("agent.voice.close")).view !== "hidden") throw new Error("The voice pill is still open"); });
    assert.equal((await say("agent.voice.open", { voice: false })).view, "pill");
    assert.equal((await say("agent.voice.type", { on: true })).typing, true);
    await app.overlay([{ action: "wait", selector: "[data-assistant-voice] input, [data-assistant-voice] textarea", state: "visible" }]);
    assert.equal((await say("agent.voice.type", { on: false })).typing, false);
    assert.equal((await say("agent.voice.close")).view, "hidden");
  });
  await app.test("The type box doesn't open while the pill is closed", { job: ["voice-type", "voice-close"], way: "failure" }, async () => {
    await assert.rejects(say("agent.voice.type", { on: true }));
  });
  const COSTS = "It needs a signed-in account and speaks with the paid voice service or a model; this script asks nothing of them";
  for (const job of ["voice-open", "voice-mute", "voice-interrupt", "voice-send", "voice-shown-dismiss", "voice-open-chat", "read-aloud-start", "read-aloud-stop", "context-compact", "thread-model-set"]) {
    app.notRun(job, { job, way: "person" }, COSTS);
  }
} finally {
  await app.finish();
}
