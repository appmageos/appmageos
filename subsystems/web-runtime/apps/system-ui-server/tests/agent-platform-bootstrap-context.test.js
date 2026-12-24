// The system prompt is the profile's behaviour plus the command reference generated
// from the packs. Nothing from the user's home (agents.md) or the agent.home guide is pasted in;
// guides are read on demand with "os docs show <topic>".
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import AIAgentService from "../src/server/services/AIAgentService.js";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { PlanApprovals } from "../src/server/ai/permissions/PlanApprovals.js";
import { createCommandRegistry } from "../src/server/ai/commands/index.js";

function service() {
  const s = Object.create(AIAgentService.prototype);
  s.toolLoop = { commands: createCommandRegistry() };
  return s;
}

test("the turn's system prompt is exactly the profile prompt: no agents.md, no pasted guide", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "appmage-agent-bootstrap-"));
  try {
    await writeFile(path.join(home, "agents.md"), "USER_BOOTSTRAP_SENTINEL");
    const systemPrompt = service()._buildSystemPrompt({ systemPrompt: "Be helpful" }, "thread-1", { username: "tester", home }, {});
    assert.equal(systemPrompt.includes("USER_BOOTSTRAP_SENTINEL"), false);
    assert.match(systemPrompt, /## Commands you can run \(generated/u);
    const loop = Object.create(AgentToolLoop.prototype);
    loop.policyByThread = new Map();
    loop.planApprovals = new PlanApprovals();
    loop._scopeFor = () => ({});
    loop._runLoop = async (state) => state.messages[0].content;
    let guideReads = 0;
    loop.toolRegistry = { discovery: { docsTopic: async () => { guideReads += 1; return { content: "OS_FACTS_AND_PROJECTS_ROUTER" }; } } };
    const delivered = await loop.startTurn({ threadId: "thread-1", config: { systemPrompt }, history: [], homeDir: home }, "help me");
    assert.equal(delivered, systemPrompt);
    assert.equal(guideReads, 0, "no guide is read to build a turn");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("The Voice conversation is the same Assistant (configured prompt), not a separate mascot persona", () => {
  const prompt = service()._buildSystemPrompt({ systemPrompt: "CONFIGURED_ASSISTANT_PROMPT" }, "avatar-live", { username: "tester", home: "/home/tester" }, { voiceMode: true });
  assert.ok(prompt.includes("CONFIGURED_ASSISTANT_PROMPT"));
  assert.doesNotMatch(prompt, /mascot companion|1-3 sentences max/u);
  assert.match(prompt, /voice spark gesture <name>/u);
  assert.match(prompt, /Gestures: wave,/u);
});

test("each profile gets its own prompt within its budget", () => {
  const s = service();
  const user = { username: "tester", home: "/home/tester" };
  const voice = s._buildSystemPrompt({ systemPrompt: "P" }, "avatar-live", user, { voiceMode: true });
  const text = s._buildSystemPrompt({ systemPrompt: "P" }, "thread-1", user, {});
  const child = s._buildSystemPrompt({ systemPrompt: "P" }, "subagent-x", user, {});
  const phone = s._buildSystemPrompt({ systemPrompt: "P" }, "voip-call-1", user, { voiceMode: true, callIntent: "Book a table for two" });
  assert.ok(voice.length / 4 < 2000 && text.length / 4 < 4000, `voice ${voice.length}, text ${text.length} chars`);
  assert.match(voice, /## You are on a voice call/u);
  assert.doesNotMatch(voice, /^shell:/mu);
  assert.match(text, /^shell: run <command>/mu);
  // A rule about a command the profile is not shown is left out (2026-12-16: the sandbox,
  // up-front requests and the keyring took the voice prompt over its budget).
  assert.doesNotMatch(voice, /agent permissions|secretEnv|os-cfg runs/u);
  assert.match(text, /agent permissions sandbox/u);
  assert.match(text, /use the keyring \(secrets list/u);
  assert.match(phone, /Book a table for two/u);
  assert.doesNotMatch(phone, /^P$/mu, "the user's persona is not used on a call with someone else");
  assert.equal(s._buildSystemPrompt({ systemPrompt: "P" }, "thread-1", user, {}), text, "stable across turns");
  assert.match(child, /## You are a background agent/u);
});

// Budget: a call's prompt under 2k tokens as it is really sent, with the installed guides and
// the default persona. A call gets the guide names only, and no rule for the text surfaces; its
// safety and permission rules stay.
test("the voice prompt with the installed guides stays under 2k tokens and keeps its safety rules", async () => {
  const { readFile } = await import("node:fs/promises");
  const guides = JSON.parse(await readFile(new URL("../../../../../project/docs/ai-agent/manifest.json", import.meta.url), "utf8")).topics;
  const persona = JSON.parse(await readFile(new URL("../src/server/defaults/ai.json", import.meta.url), "utf8"));
  const systemPrompt = JSON.stringify(persona).match(/"systemPrompt":"((?:\\.|[^"\\])*)"/u)[1];
  const s = service();
  const user = { username: "tester", home: "/home/tester" };
  const voice = s._buildSystemPrompt({ systemPrompt }, "avatar-live", user, { voiceMode: true, guides });
  const text = s._buildSystemPrompt({ systemPrompt }, "thread-1", user, { guides });
  assert.ok(guides.length > 10, "the real manifest");
  assert.ok(voice.length < 8000, `voice prompt with guides ${voice.length} chars`);
  assert.match(voice, /docs show agent\.<topic>: home, /u);
  assert.doesNotMatch(voice, /- agent\.data: /u, "no per-topic descriptions on a call");
  assert.match(text, /^- agent\.data: /mu, "the text prompt keeps them");
  assert.doesNotMatch(voice, /plan bigger and cross-app tasks|Several files go in one call/u);
  assert.match(text, /plan bigger and cross-app tasks/u);
  for (const rule of [/never ask in chat first/u, /Never ask for passwords or tokens/u, /never retry or work around it/u, /Approvals happen on screen, never by voice/u, /never tell the person it was verified/u, /Never say you found, checked or did something unless a command did it/u]) assert.match(voice, rule);
});
