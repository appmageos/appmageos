// Background model prompts are cache-friendly (2026-12-07): everything that is the same for every
// background call comes first and byte-identical; the task, time and ids come last.
//
// Background agents (sub-agents) run on Gemini 4 Hydrogen: implicit caching only, which matches a
// request from its first token. The first test builds the first request of two different
// background tasks the way a sub-agent's first model call is built (system prompt, the os tool,
// the first message with its permission note, model line, time stamp and task) in Gemini 4's
// order (config, tools, system instruction, contents) and reports the prefix they share.
// The second: workflow agent steps (OsWorkflowService._ask, background model) used to put the
// workflow's name and its allowed answers in the system prompt, so no two workflows shared one.
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import AIAgentService from "../src/server/services/AIAgentService.js";
import OsWorkflowService from "../src/server/services/OsWorkflowService.js";
import { createCommandRegistry } from "../src/server/ai/commands/index.js";
import { AgentInstalledDiscovery } from "../src/server/ai/tools/AgentInstalledDiscovery.js";
import { userMessageText } from "../src/server/ai/tools/AgentToolLoop.js";
import { PROFILES } from "../src/server/ai/tools/AgentProfiles.js";
import { permissionNote } from "../src/server/ai/permissions/PermissionNote.js";
import { modelNote } from "../src/server/ai/TurnHints.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../..");
const tokens = (chars) => Math.round(chars / 4);

function service() {
  const s = Object.create(AIAgentService.prototype);
  s.log = { warn() {}, info() {} };
  s.toolLoop = {
    commands: createCommandRegistry(),
    toolRegistry: { discovery: new AgentInstalledDiscovery({ docsRoot: path.join(REPO, "project/docs/ai-agent"), contractsRoot: path.join(REPO, "project/agent-contracts/generated") }) },
  };
  return s;
}

const config = { systemPrompt: "You are the AppMageOS assistant: a helpful, concise AI agent running locally on the user's machine." };
const user = { username: "tester", home: "/home/tester" };
const policy = { mode: "assisted", profile: { id: "default", name: "Default", rules: [] } };

/** The first model request of a background task, serialized in Gemini 4's order. */
async function firstRequest(s, { threadId, task, at }) {
  const system = s._buildSystemPrompt(config, threadId, user, { guides: await s._agentGuides() });
  const first = userMessageText({
    content: task, timestamp: at, permissionNote: permissionNote(policy),
    modelNote: modelNote({ model: "gemini-4-hydrogen", thinkingLevel: "medium", account: "Gemini", own: true }),
  });
  const head = JSON.stringify({ generationConfig: { thinkingConfig: { thinkingLevel: "medium" } }, tools: PROFILES.background.tools });
  return { system, head, first, text: `${head}${system}${first}` };
}

function sharedChars(a, b) {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i += 1;
  return i;
}

test("two background tasks share everything up to their time stamp and task", async (t) => {
  const s = service();
  const a = await firstRequest(s, { threadId: "subagent-sa-1a2b3c4d", task: "Make a widget that shows the moon phase, check it, review it and deploy it.", at: Date.parse("2026-12-07T09:14:00Z") });
  const b = await firstRequest(s, { threadId: "subagent-sa-9f8e7d6c", task: "Find the three largest files in ~/Downloads and list them with their sizes.", at: Date.parse("2026-12-07T11:52:00Z") });
  const again = await firstRequest(s, { threadId: "subagent-sa-1a2b3c4d", task: "x", at: Date.now() });
  assert.equal(a.system, b.system, "every background agent gets the same system prompt");
  assert.equal(again.system, a.system, "and the same one on every turn");
  assert.match(a.system, /## You are a background agent/u);
  const shared = sharedChars(a.text, b.text);
  // The notes are the same; the first difference is the time stamp in front of the task.
  const stampAt = a.head.length + a.system.length + a.first.indexOf("\n[", a.first.indexOf("[Model now")) + 1;
  assert.ok(shared >= stampAt, `the requests differ at ${shared}, before the time stamp (${stampAt})`);
  t.diagnostic(`background first requests share ~${tokens(shared)} of ~${tokens(a.text.length)} tokens`);
});

test("workflow agent steps of different workflows send the same system prompt", async () => {
  const sent = [];
  const agent = {
    backgroundModelFor: async () => ({ backendId: "b1", model: "gemini-4-hydrogen" }),
    backendManager: { resolveBackend: async () => ({ providerId: "gemini", model: "gemini-4-hydrogen" }) },
    inference: { chat: async (_provider, _model, messages) => { sent.push(messages); return { message: { content: "yes" } }; } },
  };
  const svc = Object.create(OsWorkflowService.prototype);
  svc._agent = async () => agent;
  const ctx = { signal: new AbortController().signal };
  await svc._ask({ name: "Morning digest" }, { instruction: "Summarise the unread mail.", input: { count: 3 } }, ctx);
  await svc._ask({ name: "Invoice check" }, { instruction: "Is this an invoice?", input: "Total due: 40 EUR", answers: ["yes", "no"] }, ctx);
  const [first, second] = sent;
  assert.equal(first[0].role, "system");
  assert.equal(first[0].content, second[0].content, "the system prompt names no workflow and no answers");
  assert.match(first[1].content, /Morning digest[\s\S]*Summarise the unread mail\.[\s\S]*"count": 3/u, "the workflow and its instruction ride on the message");
  assert.match(second[1].content, /Invoice check[\s\S]*exactly one of: yes, no[\s\S]*Is this an invoice\?[\s\S]*Total due: 40 EUR/u);
});
