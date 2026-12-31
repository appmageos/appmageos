// The Assistant's window and pill on a computer whose AI account can't answer: what a person and the Assistant can
// still do, and what is refused in words. Nothing is asked of a model or a voice service, so nothing costs money. When
// an account could answer, the cases that would start it are reported as not run.
// Run: just test-apps-live --instance <n> --app org.appmage.Agent
import assert from "node:assert/strict";
import { stat } from "node:fs/promises";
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
const store = (sql, params = [], readonly = true) => {
  const db = new Database(database, readonly ? { readonly: true } : { readwrite: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    return readonly ? db.query(sql).all(...params) : db.query(sql).run(...params);
  } finally { db.close(); }
};
const mark = randomUUID().slice(0, 8);
const LONG = `live-${mark}-long`, LATE = `live-${mark}-late`, ids = [LONG, LATE];
const row = (id) => store("SELECT * FROM threads WHERE thread_id = ?", [id])[0];
const messages = (id) => store("SELECT seq, role, content FROM messages WHERE thread_id = ? ORDER BY seq", [id]);
const add = (id, title, count) => {
  const now = Date.now();
  store("INSERT INTO threads (thread_id, title, created_at, updated_at) VALUES (?, ?, ?, ?)", [id, title, now, now], false);
  for (let seq = 0; seq < count; seq += 1) {
    const message = { role: seq % 2 ? "assistant" : "user", content: `Line ${seq} of ${title}` };
    store("INSERT INTO messages (thread_id, seq, role, content, data, created_at) VALUES (?, ?, ?, ?, ?, ?)", [id, seq, message.role, message.content, JSON.stringify(message), now], false);
  }
};
app.cleanup(async () => {
  for (const id of ids) if (row(id)) await app.rpc("AiAgentRpc.deleteThread", { threadId: id });
  assert.deepEqual(ids.filter((id) => row(id) || messages(id).length), [], "conversations of this script are left");
});
add(LONG, `Long ${mark}`, 40);

// The same made-up, paused account as in everyday.live.mjs: a paused account is never asked anything.
const readiness = async () => (await app.rpc("AiAgentRpc.getAgentSettings"))?.readiness;
let madeUp = false;
if ((await readiness())?.reason === "needs-account") {
  madeUp = true;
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
const now = await readiness(); // unknown counts as "it could answer": then nothing is started
const canAnswer = !madeUp && now?.chat !== false, canTalk = !madeUp && now?.voice !== false;

const item = (id) => `.aga-sidebar-item[data-thread-id=${JSON.stringify(id)}]`;
const view = async () => (await app.assistant("app.state.read", { id: "agent.state" })).value;
const showList = async () => { if (!(await view()).listShown) await app.person([{ action: "click", selector: '[data-tb-item="agent.list.set"] button' }]); };
const PILL = "[data-assistant-voice]", BOX = `${PILL} .aga-vc-input`;
const pill = async () => {
  const found = await app.cli(["ui", "resolve", "--surface", "shell:system_overlay", "--command", "agent.voice.open"]);
  return Object.fromEntries(["appId", "surfaceKind", "windowInstanceId", "controllerInstanceId", "generation", "surface"].filter((key) => found[key] !== undefined).map((key) => [key, found[key]]));
};
const say = async (command, input = {}) => {
  const target = await pill();
  return semanticResult(await app.cli(["ui", "semantic", JSON.stringify(target), "command", command, "--value", JSON.stringify(input)]), target, command).data;
};
const pillState = async () => (await say("app.state.read", { id: "agent.voice.state" })).value;
const pillIs = (check, what) => app.until(async () => check(await pillState()), what);

try {
  if (canAnswer) app.notRun("Compacting without a model", { job: "context-compact", way: "failure" }, "An account could answer: it would cost money");
  else await app.test("Compacting without a model changes nothing", { job: "context-compact", way: "failure" }, async () => {
    const before = messages(LONG);
    const answer = await app.rpc("AiAgentRpc.compactThread", { threadId: LONG }).catch((error) => ({ compacted: false, reason: error.message }));
    assert.equal(answer.compacted, false);
    assert.ok(answer.reason, "it doesn't say why");
    assert.deepEqual(messages(LONG), before);
  });

  await app.test("The list and a conversation made while the window was closed are there after opening", { job: "reload", way: "reopen" }, async () => {
    await app.openFromLauncher();
    await app.close();
    add(LATE, `Late ${mark}`, 2);
    await app.openFromLauncher();
    await showList();
    await app.person([{ action: "wait", selector: item(LATE), state: "visible" }, { action: "wait", selector: item(LONG), state: "visible" }]);
  });

  const options = await app.rpc("AiAgentRpc.getThreadModelOptions", { threadId: LONG });
  const choice = options.backends.flatMap((backend) => backend.models.map((model) => ({ backendId: backend.id, model: model.id })))[0];
  const stored = () => ({ backendId: row(LONG).backend_id ?? null, model: row(LONG).model ?? null });
  const nothing = { backendId: null, model: null };
  await app.test("A model of an account that isn't there is refused", { job: "thread-model-set", way: "failure" }, async () => {
    await assert.rejects(app.rpc("AiAgentRpc.setThreadModel", { threadId: LONG, backendId: `none-${mark}`, model: "none" }));
    assert.deepEqual(stored(), nothing);
  });
  if (!choice) {
    for (const way of ["person", "assistant", "reopen"]) app.notRun(`Choose a model (${way})`, { job: "thread-model-set", way }, "No account on this computer offers a model");
  } else {
    await app.test("The Assistant's way of choosing a model stores it, and takes it back", { job: "thread-model-set", way: "assistant" }, async () => {
      await app.rpc("AiAgentRpc.setThreadModel", { threadId: LONG, ...choice });
      assert.deepEqual(stored(), choice);
      await app.rpc("AiAgentRpc.setThreadModel", { threadId: LONG, useDefault: true });
      assert.deepEqual(stored(), nothing);
    });
    const option = `.agc-opt[data-kind="model"][data-backend=${JSON.stringify(choice.backendId)}][data-value=${JSON.stringify(choice.model)}]`;
    await app.test("Choose a model below the message box", { job: "thread-model-set", way: "person" }, async () => {
      await app.person([{ action: "click", selector: item(LONG) }]);
      await app.until(async () => (await view()).threadId === LONG, "The conversation did not open");
      await app.person([{ action: "click", selector: ".agc-trigger" }, { action: "wait", selector: option, state: "visible" }, { action: "click", selector: option }]);
      await app.until(() => stored().model === choice.model, "The chosen model is not stored");
      await app.person([{ action: "key", key: "Escape" }]);
    });
    await app.test("The chosen model is still chosen after closing and opening", { job: "thread-model-set", way: "reopen" }, async () => {
      await app.close();
      await app.openFromLauncher();
      await showList();
      await app.person([{ action: "click", selector: item(LONG) }, { action: "wait", selector: ".agc-trigger", state: "visible" }, { action: "click", selector: ".agc-trigger" },
        { action: "wait", selector: `${option}[aria-checked="true"]`, state: "visible" }, { action: "key", key: "Escape" }]);
      assert.deepEqual(stored(), choice);
    });
  }

  await app.test("Stop reading aloud while nothing is read changes nothing", { job: "read-aloud-stop", way: "failure" }, async () => {
    assert.equal((await app.assistant("agent.read-aloud.stop")).wasReading, false);
  });

  app.cleanup(async () => { if ((await say("agent.voice.close")).view !== "hidden") throw new Error("The voice pill is still open"); });
  await app.test("Muting and interrupting are refused while there is no call", { job: ["voice-mute", "voice-interrupt"], way: "failure" }, async () => {
    assert.equal((await pillState()).voice.on, false);
    await assert.rejects(say("agent.voice.mute", { muted: true }), /No voice call is running/u);
    await assert.rejects(say("agent.voice.interrupt"), /No voice call is running/u);
  });
  await app.test("Nothing is sent while the pill is closed", { job: "voice-send", way: "failure" }, async () => {
    const before = store("SELECT COUNT(*) AS n FROM messages")[0].n;
    await assert.rejects(say("agent.voice.send", { text: `Not sent ${mark}` }), /The voice pill is not open/u);
    assert.equal(store("SELECT COUNT(*) AS n FROM messages")[0].n, before);
  });
  await app.test("The pill's type box opens with its button and closes with Escape", { job: "voice-type", way: "person" }, async () => {
    await say("agent.voice.open", { voice: false });
    await app.overlay([{ action: "click", selector: `${PILL} .aga-vc-typebtn` }, { action: "wait", selector: BOX, state: "visible" }]);
    await pillIs((now) => now.typing, "The type box is not open");
    await app.overlay([{ action: "type", selector: BOX, value: "Not sent" }, { action: "key", selector: BOX, key: "Escape" }]);
    await pillIs((now) => !now.typing && now.view === "pill", "Escape did not close only the type box");
  });
  await app.test("The pill closes with its Close button", { job: "voice-close", way: "person" }, async () => {
    if ((await pillState()).view !== "pill") await say("agent.voice.open", { voice: false });
    await app.overlay([{ action: "click", selector: `${PILL} [data-voice-action="end"]` }]);
    await pillIs((now) => now.view === "hidden", "The pill is still open");
  });
  await app.test("Closed with an open type box, the pill opens without it", { job: ["voice-type", "voice-close"], way: "reopen" }, async () => {
    await say("agent.voice.open", { voice: false });
    await say("agent.voice.type", { on: true });
    await say("agent.voice.close");
    const again = await say("agent.voice.open", { voice: false });
    assert.deepEqual([again.view, again.typing], ["pill", false]);
    await say("agent.voice.close");
  });

  if (canTalk) app.notRun("Voice without an account that can answer", { job: "voice-open", way: "failure" }, "An account could answer: the call would be a paid one");
  else {
    await app.test("Voice says why it doesn't start, and no call is on", { job: "voice-open", way: "failure" }, async () => {
      await say("agent.voice.open", { voice: true }).catch(() => {}); // the command answers with a failure; what counts is what is shown
      await pillIs((now) => now.view === "pill" && now.notice, "The pill doesn't say why voice didn't start");
      assert.equal((await pillState()).voice.on, false);
      assert.ok((await app.overlay([{ action: "text", selector: PILL }]))[0].trim(), "The pill is empty");
      await say("agent.voice.close");
    });
    await app.test("Read aloud without a voice service reads nothing and says so", { job: "read-aloud-start", way: "failure" }, async () => {
      await app.assistant("agent.thread.open", { threadId: LONG });
      await assert.rejects(app.assistant("agent.read-aloud.start"));
      assert.equal((await app.assistant("agent.read-aloud.stop")).wasReading, false);
    });
  }

  const VOICE = (await pillState()).threadId;
  await app.test("The pill's button opens the Voice conversation in the window", { job: "voice-open-chat", way: "person" }, async () => {
    await say("agent.voice.open", { voice: false });
    await app.overlay([{ action: "click", selector: `${PILL} .aga-vc-expand` }]);
    await app.until(async () => (await view()).threadId === VOICE, "The window doesn't show the Voice conversation");
    await pillIs((now) => now.view === "hidden", "The pill stays although no call is on");
  });
  await app.test("The Assistant opens the Voice conversation from the pill", { job: "voice-open-chat", way: "assistant" }, async () => {
    await app.assistant("agent.thread.open", { threadId: LONG });
    await say("agent.voice.open", { voice: false });
    await say("agent.voice.open-chat");
    await app.until(async () => (await view()).threadId === VOICE, "The window doesn't show the Voice conversation");
  });
} finally {
  await app.finish();
}
