// Nothing raw and nothing pieced together: every sentence in the window is a whole one that can be translated.
import test from "node:test";
import assert from "node:assert/strict";
import { openAgent } from "./fixtures/agent-window.js";
import { seen } from "../../studio/tests/fixtures/mini-dom.js";

const RAW = /ECONN|SQLITE|\(error\)/;

test("a message without an answer, and changes that fail, are said in plain words", async () => {
  const w = await openAgent({ server: (method) => {
    if (/chat$|deleteThread|renameThread|setThreadFlag|transcribeAudio/u.test(method)) throw new Error("SQLITE_BUSY: ECONNRESET 127.0.0.1");
    return undefined;
  } });
  try {
    await w.app.send("Hello");
    assert.match(seen(w.conversation()), /There was no answer/);
    assert.doesNotMatch(seen(w.conversation()), RAW);
    await w.app.deleteThread("t1");
    await w.app.renameThread("t1", "New");
    await w.app.setThreadFlag("t1", "pinned", true);
    w.app._blobToBase64 = async () => "QUJD";
    await w.app.transcribe({ type: "audio/webm" });
    assert.equal(w.notices.length, 4);
    for (const notice of w.notices) { assert.doesNotMatch(notice, RAW); assert.match(notice, /Try again\.$/); }
  } finally { w.close(); }
});

test("the one-time setup and the small model's note are whole sentences for the translator", async () => {
  const w = await openAgent();
  try {
    const asked = [];
    w.app.t = (text, vars) => { asked.push(text); return text.replace(/\{\{(\w+)\}\}/gu, (_all, name) => vars[name]); };
    const say = (status) => { asked.length = 0; const said = w.app.timeline._formatModelStatus(status); assert.equal(asked.length, 1, said); return said; };
    assert.equal(say({ phase: "downloading", percent: 41.6, kind: "llm" }), "Downloading the on-device AI, a one-time setup: 42%");
    assert.equal(say({ phase: "downloading", kind: "tts" }), "Downloading the on-device voice, a one-time setup…");
    assert.equal(say({ phase: "loading_model", kind: "stt" }), "Starting the on-device voice…");
    for (const note of [{ backendName: "Qwen3 0.6B" }, { content: "Qwen3 0.6B is a lightweight on-device model. Responses may be less capable than a larger model. Manage this in Settings → AI." }]) {
      assert.match(w.app.timeline._qualityNote(note), /^Qwen3 0\.6B is a small on-device model, so/);
    }
  } finally { w.close(); }
});
