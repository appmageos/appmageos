// Mail, Calendar and Chat say the same when their data can't be opened yet, and open by themselves later.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { OpensByItself, whyNotOpen } from "../src/server/database/opensByItself.js";
import { RpcClient } from "../src/client/core/RpcClient.js";
import { errorEnvelope } from "../../user-session-server/src/shared/protocol.js";
import { waitingToOpenText, waitsToOpen } from "../../../packages/app-sdk/waiting-to-open.js";

const MB = 1e6;
const plain = (key, values = {}) => key.replace(/\{(\w+)\}/gu, (_, name) => values[name]);
const coded = (code, more) => Object.assign(new Error("inner words /home/x.db"), { code, ...more });
const later = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("each app says what it waits for, how much it needs, that nothing is lost and that it opens by itself, in five languages", async () => {
  for (const [app, name, kept] of [["mail", "Mail", "No mail is lost."], ["calendar", "Calendar", "No event is lost."], ["chat", "Chat", "No message is lost."]]) {
    assert.deepEqual(waitingToOpenText({ app, reason: "NO_SPACE", neededBytes: 41.2 * MB, freeBytes: 40.9 * MB }, plain), {
      title: `${name} is waiting for free space`,
      lines: ["It needs 42 MB of free space and 40 MB is free.", `Free some space on this computer, and ${name} opens by itself.`, kept] });
    assert.equal(waitingToOpenText({ app, reason: "NO_SPACE" }, plain).lines.length, 2, "without numbers none are made up");
    for (const reason of ["NOT_WRITABLE", "COPY_NOT_WHOLE"]) {
      const text = waitingToOpenText({ app, reason }, plain);
      assert.equal(text.title, `${name} can't open yet`); assert.match(text.lines.join(" "), /tries again by itself\. No \w+ is lost\.$/u);
    }
  }
  const used = new Set();
  for (const app of ["mail", "calendar", "chat", "other"]) for (const reason of ["NO_SPACE", "NOT_WRITABLE", "COPY_NOT_WHOLE"]) waitingToOpenText({ app, reason, neededBytes: MB, freeBytes: 0 }, (key) => { used.add(key); return key; });
  for (const language of ["en", "es", "ar", "ta", "hi"]) {
    const words = JSON.parse(await readFile(new URL(`../src/client/i18n/${language}.json`, import.meta.url), "utf8"));
    for (const key of used) {
      assert.ok(words[key], `${language}: ${key}`);
      assert.deepEqual((words[key].match(/\{\w+\}/gu) || []).sort(), (key.match(/\{\w+\}/gu) || []).sort(), `${language}: ${key}`);
    }
  }
});

test("a full disk is recognised however SQLite says it, and other errors stay what they are", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "not-open-"));
  try {
    const dbPath = path.join(dir, "a.db"); await writeFile(dbPath, Buffer.alloc(5 * MB));
    const ask = (error, free) => whyNotOpen({ app: "chat", dbPath, error, freeBytes: async () => free });
    const full = await ask(new Error("disk I/O error"), 0);
    assert.deepEqual(full.details, { app: "chat", reason: "NO_SPACE", neededBytes: 5 * MB + 32 * 1024 * 1024, freeBytes: 0 });
    assert.ok(!full.message.includes("I/O"));
    assert.deepEqual((await ask(coded("NO_SPACE"), 900 * MB)).details, { app: "chat", reason: "NO_SPACE" }, "a limit on the folder: the disk's numbers would say that it fits");
    assert.deepEqual((await ask(coded("NOT_WRITABLE"), 900 * MB)).details, { app: "chat", reason: "NOT_WRITABLE" });
    const other = new Error("file is not a database");
    assert.equal(await ask(other, 900 * MB), other);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("the page gets the reason and the numbers, and no notice pops up at each call", async () => {
  const notices = [];
  const client = new RpcClient({ on() {}, sendRequest() {} }, { notifier: { error: (text) => notices.push(text) } });
  const answer = async (error) => { const call = client.call("MailRpc.getInboxes"); client.handleRpcResponse(JSON.parse(JSON.stringify(errorEnvelope(client.rpcIdCounter, error)))); return call.catch((e) => e); };
  const details = { app: "mail", reason: "NO_SPACE", neededBytes: 40 * MB, freeBytes: MB };
  assert.deepEqual(waitsToOpen(await answer(coded("WAITS_TO_OPEN", { details }))), details);
  assert.deepEqual(notices, []);
  assert.equal(waitsToOpen(await answer(new Error("else"))), null);
  assert.equal(notices.length, 1);
});

test("opening is tried until it works, the rest of the start then runs once, and a stop ends it", async () => {
  const waits = () => Object.assign(new Error("wait"), { code: "WAITS_TO_OPEN", details: { reason: "NO_SPACE" } });
  let tries = 0; const starts = [], said = [];
  const opener = new OpensByItself({ againMs: 5, log: { error: (text) => said.push(text), info() {} } });
  assert.equal(await opener.start(async () => { if ((tries += 1) < 4) throw waits(); }, async (late) => { starts.push(late); }), false);
  await later(80);
  assert.deepEqual([tries, starts, said.length], [4, [true], 1]);
  assert.equal(await opener.start(async () => {}, async (late) => { starts.push(late); }), true);
  assert.deepEqual(starts, [true, false]);
  await assert.rejects(opener.start(async () => { throw new Error("broken"); }, async () => {}), /broken/u);
  tries = 0;
  await opener.start(async () => { tries += 1; throw waits(); }, async () => {}); opener.stop();
  await later(30);
  assert.equal(tries, 1);
});
