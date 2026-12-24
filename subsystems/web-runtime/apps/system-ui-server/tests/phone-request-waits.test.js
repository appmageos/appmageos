// A message from the person's phone runs in the same tool loop as one typed at the computer: what needs a question
// waits for the person's answer, and a written "yes" is a message, not an answer.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import AIAgentService from "../src/server/services/AIAgentService.js";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { ApprovalRouter } from "../src/server/ai/approvals/ApprovalRouter.js";
import { BUILT_IN_PROFILES, normalizeProfile } from "../src/server/ai/permissions/PermissionProfiles.js";
import { REMOTE_METHODS } from "../src/server/ai/remote/RemoteAssistantAllowList.js";

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const catalogue = JSON.parse(await readFile(new URL("../../../../../project/agent-contracts/generated/catalogue.json", import.meta.url), "utf8"));
const riskOf = (method) => { const { risk, everyday } = catalogue.entries.find((entry) => entry.id === `rpc:${method}`); return { id: method, risk, ...(everyday ? { everyday } : {}) }; };

/** The real service, queue, tool loop and approval router; only the model and the operations themselves are made up. */
async function phone(profileId, method, params) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "appmage-phone-"));
  const svc = new AIAgentService({ getService: async () => null, io: { emit() {} } }, {});
  Object.assign(svc, { log: quiet, triggerRunner: {}, _activeControllers: new Map(), identity: { requireCurrentUser: () => ({ home: dir }) }, osConfig: { getCurrentUserConfigDir: () => dir } });
  svc._storeForCurrentUser = () => ({ loadAgentContext: async () => [], append: async () => {}, incrementUnread: async () => {}, listThreads: async () => [] });
  const profile = normalizeProfile(BUILT_IN_PROFILES.find((item) => item.id === profileId));
  Object.assign(svc, { _autoTitleIfNeeded: async () => {}, _maybeNotifyQualityWarning: async () => {}, resolvePermissionPolicy: async () => ({ mode: "assisted", profile }),
    getAgentConfig: async () => ({ enabled: true, systemPrompt: "", provider: "openai", model: "x" }) });
  svc.approvalRouter = new ApprovalRouter({ file: path.join(dir, "approvals.json") });
  const step = { message: { role: "assistant", content: null, tool_calls: [{ id: "c1", function: { name: "os_rpc_call", arguments: JSON.stringify({ method, params }) } }] } };
  let asked = 0;
  svc.toolLoop = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, { chat: async () => (asked++ ? { message: { role: "assistant", content: "Done." } } : step) }, quiet);
  svc.toolLoop.toolRegistry.discovery = { ...svc.toolLoop.toolRegistry.discovery, readShard: async () => ({ methods: [riskOf(method)] }) };
  const ran = [];
  svc.toolLoop.toolRegistry.execute = async (name, args) => { ran.push(args.method || name); return { ok: true }; };
  const write = (message) => REMOTE_METHODS["AiAgentRpc.chat"].run(svc, { threadId: "t1", message }, { origin: "phone" });
  const waiting = async () => (await svc.approvalRouter.list({ status: "pending" })).map((request) => request.id);
  return { svc, ran, write, waiting };
}

for (const [profile, method, params, words, window = false] of [
  ["default", "StudioRpc.previewShare", { projectId: "p1", lan: true }, "share the preview of project p1 on my network", true],
  ["default", "CaptureRpc.trimRecording", { path: "a.mp4", start: 1, end: 2, replace: true }, "cut the recording a.mp4 to its first second"],
  ["developer", "ChatRpc.addReaction", { messageId: "m1", reaction: "+1" }, "react with a thumbs up to message m1", true],
  ["developer", "MailRpc.retryOutbox", {}, "send the waiting mails"],
]) test(`${method} asked for from the phone waits for the person (${profile})`, async () => {
  const { svc, ran, write, waiting } = await phone(profile, method, params);
  const outcome = await write(words);
  assert.equal(outcome.type, "pendingApproval");
  assert.deepEqual(ran, []);
  assert.deepEqual(await waiting(), [outcome.approval.id], "the request is on the list the phone and the computer read");
  // An id the sentence doesn't say can't be approved on the phone, only in the Assistant's window.
  if (window) {
    await assert.rejects(svc.answerApproval(outcome.approval.id, true, { channel: "device" }), /Open the Assistant/u);
    assert.deepEqual(ran, []);
    await svc.resumeToolApproval("t1", outcome.approval.id, true, {});
  } else assert.deepEqual(await svc.answerApproval(outcome.approval.id, true, { channel: "device" }), { ok: true, status: "approved" });
  for (let i = 0; i < 400 && !ran.length; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(ran, [method], "it runs once, after the answer");
});

test("a written yes from the phone closes the request and runs nothing", async () => {
  const { ran, write, waiting } = await phone("default", "StudioRpc.previewShare", { projectId: "p1", lan: true });
  assert.equal((await write("share the preview")).type, "pendingApproval");
  await write("yes, do it");
  assert.deepEqual(ran, []);
  assert.deepEqual(await waiting(), []);
});
