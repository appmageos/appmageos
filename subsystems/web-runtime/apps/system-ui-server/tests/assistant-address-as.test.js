// 2026-12-09 (showcase take): the Assistant said the signed-in person's real first name aloud on camera
// ("...not a supported language, <name>."). The account name reached the model through the
// system prompt's user line (and voice memory facts). The addressAs setting decides what the
// Assistant calls the person: their account name (as before), only a nickname, or no name.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import AIAgentService from "../src/server/services/AIAgentService.js";
import { createCommandRegistry } from "../src/server/ai/commands/index.js";
import { normalizeAddressAs, DEFAULT_AI_SETTINGS } from "../src/server/ai/UserAiSettingsStore.js";
import { VoiceMemory, NO_OWN_NAME_RULE } from "../src/server/ai/memory/VoiceMemory.js";
import { isAssistantSelfService } from "../src/core/agent-self-services.js";

const user = { username: "alex", home: "/home/alex" };
function service(settings = {}) {
  const s = Object.create(AIAgentService.prototype);
  s.toolLoop = { commands: createCommandRegistry() };
  s.identity = { getCurrentUser: () => ({ ...user, realName: "Alex Bala" }) };
  let stored = { ...settings };
  s.settingsStore = { read: async () => stored };
  s.saveAgentSettings = async (patch) => { stored = { ...stored, ...patch }; return stored; };
  return s;
}
const prompt = (addressAs, threadId = "thread-1", options = {}) => service()._buildSystemPrompt({ systemPrompt: "P", addressAs }, threadId, user, options);

test("by default the Assistant knows the account name, as before", () => {
  assert.deepEqual(DEFAULT_AI_SETTINGS.addressAs, { mode: "name", nickname: "" });
  assert.match(prompt(undefined), /for user "alex" \(home \/home\/alex\)/u);
});

test("with no name or a nickname, the account name is nowhere in any profile's prompt", () => {
  for (const [threadId, options] of [["thread-1", {}], ["avatar-live", { voiceMode: true }], ["subagent-sa-1", {}]]) {
    const none = prompt({ mode: "none" }, threadId, options);
    assert.doesNotMatch(none, /alex/iu, threadId);
    assert.match(none, /Never address the person by any name, even one found in contacts/u);
    const nick = prompt({ mode: "nickname", nickname: "Kay" }, threadId, options);
    assert.doesNotMatch(nick, /alex/iu, threadId);
    assert.match(nick, /Call the person "Kay"; never any other name/u);
  }
  assert.deepEqual(normalizeAddressAs({ mode: "nickname", nickname: "  " }), { mode: "none", nickname: "" }, "a nickname mode with no nickname is no name");
  assert.deepEqual(normalizeAddressAs({ mode: "bogus" }), { mode: "name", nickname: "" });
});

test("voice memory keeps the person's name out when they chose a nickname or no name", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "address-memory-"));
  const seen = [];
  const memory = new VoiceMemory({ dir: () => dir, summarize: async (m) => { seen.push(m); return '{"summary":"The user asked about lunch.","facts":["The user\'s name is Alex","Prefers mornings"]}'; } });
  await memory.endCall("vs_1", [{ role: "user", content: "lunch?", voiceSessionId: "vs_1" }, { role: "assistant", content: "Noon.", voiceSessionId: "vs_1" }], { ownName: false });
  assert.ok(seen[0][0].content.includes(NO_OWN_NAME_RULE), "the summary call is told not to keep it");
  const s = service({ addressAs: { mode: "none" } });
  const block = await memory.block(Date.now(), { hideNames: s._ownNamesToHide({ addressAs: { mode: "none" } }) });
  assert.doesNotMatch(block, /alex/iu, "a fact already kept that says it is left out");
  assert.match(block, /Prefers mornings/u);
  assert.match(await memory.block(Date.now(), { hideNames: s._ownNamesToHide({ addressAs: { mode: "name" } }) }), /Alex/u, "name mode keeps it");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("the person can change it by asking: the Assistant may read and set it, and the change is verified", async () => {
  assert.equal(isAssistantSelfService("AiAgentRpc.getAddressAs"), false);
  assert.equal(isAssistantSelfService("AiAgentRpc.setAddressAs"), false);
  assert.equal(isAssistantSelfService("AiAgentRpc.saveAgentSettings"), true, "the rest of its settings stay out");
  const s = service();
  assert.deepEqual(await s.setAddressAs({ mode: "nickname", nickname: "Kay" }), { mode: "nickname", nickname: "Kay", verified: true });
  assert.deepEqual(await s.getAddressAs(), { mode: "nickname", nickname: "Kay", say: 'Call the person "Kay" and no other name.' });
  await s.setAddressAs({ mode: "none" });
  assert.match((await s.getAddressAs()).say, /not to be called by any name/u, "read by the Assistant, the setting says what to do");
});
