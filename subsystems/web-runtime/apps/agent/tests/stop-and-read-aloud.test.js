// Stop, Stop all and Read aloud say when they didn't work, and reading aloud can be stopped.
import test from "node:test";
import assert from "node:assert/strict";
import { openAgent, settle } from "./fixtures/agent-window.js";

const button = (w, title) => w.conversation().querySelectorAll("button").find((b) => b.getAttribute("title") === title);

async function withReply(server, run) {
  const w = await openAgent({ server: (method, params) => (method === "AiAgentRpc.chat" ? { type: "message", message: { role: "assistant", content: "A **good** answer." } } : server(method, params)) });
  try { await w.app.send("Hello"); await run(w, (method) => w.calls.filter(([m]) => m === method).map(([, params]) => params)); } finally { w.close(); }
}
const speaking = (method) => ({ "AiAgentRpc.synthesizeAvatarSpeech": { audioBase64: "QUJD", mimeType: "audio/wav" }, "AudioEngineRpc.playVoice": { sessionId: "s1" }, "AudioEngineRpc.stopPlay": { stopped: true } }[method]);

test("Read aloud plays the words, its button stops it, and it is over when the sound ends", async () => {
  await withReply(speaking, async (w, calls) => {
    button(w, "Read aloud").click();
    await settle();
    assert.deepEqual(calls("AiAgentRpc.synthesizeAvatarSpeech"), [{ text: "A good answer." }]);
    button(w, "Stop reading aloud").click();
    await settle();
    assert.deepEqual(calls("AudioEngineRpc.stopPlay"), [{ sessionId: "s1" }]);
    button(w, "Read aloud").click();
    await settle();
    await w.emit("audio-playback-ended", { sessionId: "another" });
    assert.ok(button(w, "Stop reading aloud"));
    await w.emit("audio-playback-ended", { sessionId: "s1" });
    assert.ok(button(w, "Read aloud"));
    assert.deepEqual(w.notices, []);
  });
});

test("the Assistant's command stops reading aloud, as the button does", async () => {
  await withReply(speaking, async (w, calls) => {
    button(w, "Read aloud").click();
    await settle();
    assert.equal((await w.app.stopReadingAloud({})).result?.wasReading, true);
    assert.deepEqual(calls("AudioEngineRpc.stopPlay"), [{ sessionId: "s1" }]);
    assert.ok(button(w, "Read aloud"));
    assert.equal((await w.app.stopReadingAloud({})).result?.wasReading, false);
  });
});

test("Read aloud that doesn't work says so in plain words", async () => {
  for (const broken of ["AiAgentRpc.synthesizeAvatarSpeech", "AudioEngineRpc.playVoice"]) {
    await withReply((method) => { if (method === broken) throw new Error("paplay: ENOENT"); return speaking(method); }, async (w) => {
      button(w, "Read aloud").click();
      await settle();
      assert.deepEqual(w.notices, ["This reply couldn't be read aloud. Try again."]);
      assert.ok(button(w, "Read aloud"));
    });
  }
});

test("Stop and Stop all that didn't reach the Assistant say so", async () => {
  let answer;
  const w = await openAgent({ server: (method) => {
    if (method === "AiAgentRpc.chat") return new Promise((resolve) => { answer = resolve; });
    if (method === "AiAgentRpc.stopTurn") throw new Error("ECONNRESET");
    return undefined;
  } });
  try {
    void w.app.send("Long work");
    await settle();
    w.app.composer.sendBtn.click();
    await settle();
    w.app.composer.stopAllBtn.click();
    await settle();
    assert.equal(w.notices.length, 2);
    for (const notice of w.notices) assert.match(notice, /couldn't be stopped/);
    answer({ type: "message", message: { role: "assistant", content: "Done." } });
    await settle();
  } finally { w.close(); }
});

test("Stop works for a turn whose call to the server ended before the turn did", async () => {
  const w = await openAgent({ server: (method) => {
    if (method === "AiAgentRpc.chat") throw Object.assign(new Error("AiAgentRpc.chat timed out"), { code: "RPC_TIMEOUT" });
    return method === "AiAgentRpc.stopTurn" ? { stopped: true } : undefined;
  } });
  try {
    await w.app.send("Long work");
    w.app.composer.sendBtn.click();
    await settle();
    assert.equal(w.calls.filter(([method]) => method === "AiAgentRpc.stopTurn").length, 1);
  } finally { w.close(); }
});
