// A talk with the Assistant on a fresh 0.3 install (2026-12-18): "Launch it now" for a Windows app was silent
// for a minute, typed questions were answered like a voice caption, and no call was remembered.
import test from "node:test";
import assert from "node:assert/strict";
import { launchWithin } from "../src/server/helpers/app-shown.js";
import { REPLY_STYLE, VOICE_GUIDE } from "../src/server/ai/prompts/AgentPrompts.js";
import AIAgentService from "../src/server/services/AIAgentService.js";

test("a slow app start answers 'still starting' and the start runs on", async () => {
  let finish; let done = false;
  const launch = new Promise((resolve) => { finish = resolve; }).then(() => { done = true; return { success: true }; });
  const result = await launchWithin(launch, "double-commander", 20);
  assert.equal(result.starting, true);
  assert.match(result.note, /not that it is open/u);
  finish(); await launch;
  assert.equal(done, true);
});

test("a quick start keeps its own result, a quick failure its own error, a late failure is reported", async () => {
  assert.deepEqual(await launchWithin(Promise.resolve({ success: true, mode: "web" }), "x", 50), { success: true, mode: "web" });
  await assert.rejects(launchWithin(Promise.reject(new Error("no such app")), "x", 50), /no such app/u);
  const late = []; let fail;
  await launchWithin(new Promise((_, reject) => { fail = reject; }), "x", 10, (error) => late.push(error.message));
  fail(new Error("Box stopped")); await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(late, ["Box stopped"]);
});

test("typed questions get a real answer; a call stays short", () => {
  assert.match(REPLY_STYLE, /gets a real answer, not a caption/u);
  assert.match(REPLY_STYLE, /found nothing about what was asked, say that plainly/u);
  assert.match(VOICE_GUIDE, /one sentence, two at most/u);
});

test("the helper calls around a call use the account a turn would use when the settings name none", async () => {
  const self = { getAgentConfig: async () => ({}), _threadTurnConfig: async () => ({ provider: "appmage-cloud", model: "appmage-basic" }) };
  assert.deepEqual(await AIAgentService.prototype._helperModelConfig.call(self), { provider: "appmage-cloud", model: "appmage-basic" });
  self.getAgentConfig = async () => ({ avatarProvider: "openai", avatarModel: "small", model: "big" });
  assert.deepEqual(await AIAgentService.prototype._helperModelConfig.call(self), { provider: "openai", model: "small" });
});
