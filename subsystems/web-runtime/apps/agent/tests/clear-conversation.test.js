// Clearing a conversation deletes its messages for good, so it always asks, no key does it (Ctrl+L also
// worked while typing in the message box), and the messages stay on screen unless the server deleted them.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { OsAgentApp } from "../src/client/components/OsAgentApp.js";

function agent({ answer = true, clear = async () => ({ success: true }) } = {}) {
  const calls = { rpc: [], asked: [], notices: [], renders: 0 };
  const app = Object.create(OsAgentApp.prototype);
  const own = {
    threadId: "t1", messages: [{ role: "user", content: "keep me" }], log: { warn() {} }, t: (text) => text, unsent: { of: () => ({ text: "" }) },
    notify: (text) => calls.notices.push(text), _renderAll: () => { calls.renders += 1; },
    confirmDialog: async (message, options) => { calls.asked.push({ message, options }); return typeof answer === "function" ? answer(app) : answer; },
    rpc: async (method, params) => { calls.rpc.push([method, params]); return clear(app); },
  };
  for (const [name, value] of Object.entries(own)) Object.defineProperty(app, name, { value, writable: true, configurable: true });
  return { app, calls };
}

test("clearing asks first, and Cancel deletes nothing", async () => {
  const { app, calls } = agent({ answer: false });
  await app.clearConversation();
  assert.equal(calls.asked.length, 1);
  assert.equal(calls.asked[0].options.isDestructive, true);
  assert.deepEqual(calls.rpc, []);
  assert.equal(app.messages.length, 1);
});

test("after yes, the conversation that was asked about is cleared", async () => {
  const { app, calls } = agent();
  await app.clearConversation();
  assert.deepEqual(calls.rpc, [["AiAgentRpc.clearHistory", { threadId: "t1" }]]);
  assert.equal(app.messages.length, 0);
});

test("a failed or unconfirmed clear keeps the messages on screen and says so", async () => {
  for (const clear of [async () => { throw new Error("ENOSPC: disk full"); }, async () => ({ success: false }), async () => null]) {
    const { app, calls } = agent({ clear });
    await app.clearConversation();
    assert.equal(app.messages.length, 1);
    assert.equal(calls.notices.length, 1);
    assert.doesNotMatch(calls.notices[0], /ENOSPC/);
  }
});

test("another conversation opened meanwhile is neither deleted nor emptied", async () => {
  const other = [{ role: "user", content: "other" }];
  const { app, calls } = agent({ clear: async (self) => { self.threadId = "t2"; self.messages = other; return { success: true }; } });
  await app.clearConversation();
  assert.equal(calls.rpc[0][1].threadId, "t1");
  assert.equal(app.messages, other);
});

test("no key clears a conversation", () => {
  const source = fs.readFileSync(new URL("../src/client/components/OsAgentApp.js", import.meta.url), "utf8");
  assert.doesNotMatch(source, /registerHotkey\([^\n]*clearConversation/);
  assert.doesNotMatch(source, /agent\.history\.clear[^\n]*shortcut/);
});

test("only the question about the Voice conversation says that the memory of the calls goes too", async () => {
  const languages = ["en", "ta", "es", "hi", "ar"].map((language) => JSON.parse(fs.readFileSync(new URL(`../../system-ui-server/src/client/i18n/${language}.json`, import.meta.url), "utf8")));
  for (const [threadId, says] of [["avatar-live", true], ["t1", false]]) {
    const { app, calls } = agent({ answer: false });
    app.threadId = threadId;
    await app.clearConversation();
    const question = calls.asked[0].message;
    assert.equal(/remembers from your voice calls/u.test(question), says, question);
    for (const texts of languages) assert.ok(texts[question], question);
  }
});

test("when Voice couldn't be cleared or deleted after the memory of the calls went, the person is told so", async () => {
  const languages = ["en", "ta", "es", "hi", "ar"].map((language) => JSON.parse(fs.readFileSync(new URL(`../../system-ui-server/src/client/i18n/${language}.json`, import.meta.url), "utf8")));
  const fails = async () => { throw Object.assign(new Error("disk full"), { code: "VOICE_MEMORY_DELETED" }); };
  for (const act of [(app) => app.clearConversation(), (app) => app.deleteThread("avatar-live")]) {
    const { app, calls } = agent({ clear: fails });
    app.log.error = () => {};
    app.threadId = "avatar-live";
    await act(app);
    assert.equal(calls.notices.length, 1);
    assert.match(calls.notices[0], /remembered from your voice calls is gone/u);
    for (const texts of languages) assert.ok(texts[calls.notices[0]], calls.notices[0]);
  }
});
