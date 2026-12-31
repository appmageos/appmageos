// After deleting the open conversation the window shows one that is still in use.
import test from "node:test";
import assert from "node:assert/strict";
import { openAgent } from "./fixtures/agent-window.js";

async function window(run) { const w = await openAgent(); try { await run(w); } finally { w.close(); } }

test("deleting the open conversation doesn't land on an archived one", () => window(async (w) => {
  const opened = [];
  w.app.loadThreads = async () => { w.app.threads = [{ threadId: "old", archived: true }, { threadId: "next" }]; };
  w.app.switchThread = async (id) => { opened.push(id); };
  await w.app.deleteThread(w.app.threadId);
  assert.deepEqual(opened, ["next"]);
}));
