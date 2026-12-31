// 2026-12-06, test laptop g.wf.list: on a call "what workflows have I got saved?"
// had "workflow list" refused (voice may not run that pack), its "instead" offered
// ProjectsRpc.workflowList and listWindowPlaces, the wrong read failed, and the reply was
// "You don't have any saved workflows right now." A refused command now offers the RPC it
// would itself call, and a reply may not claim something is absent when the read never worked.
import test from "node:test";
import assert from "node:assert/strict";
import { claimCheck, recordOf, familyOf } from "../src/server/ai/tools/ClaimCheck.js";
import { PROFILES } from "../src/server/ai/tools/AgentProfiles.js";
import { createCommandRegistry } from "../src/server/ai/commands/index.js";
import { AgentCatalogue } from "../src/server/ai/catalogue/AgentCatalogue.js";

const refused = (cmd) => ({ tool: cmd, family: familyOf(cmd), change: false, ok: false, verified: false, error: "not available" });
const registry = createCommandRegistry({ catalogue: await new AgentCatalogue().load() });

test("a command voice may not run offers the RPC it would call first", async () => {
  for (const [cmd, rpc] of [["workflow list", "rpc:WorkflowRpc.list"], ["workflow runs", "rpc:WorkflowRpc.runs"], ["thread send", "rpc:WorkflowRpc.sendToThread"], ["thread new", "rpc:WorkflowRpc.newThread"]]) {
    const { result } = await registry.resolve({ cmd }, { grants: PROFILES.voice.grants });
    assert.equal(result?.code, "NOT_GRANTED", cmd);
    assert.equal(result.instead?.[0], `do ${rpc}`, `${cmd} -> ${JSON.stringify(result.instead)}`);
  }
});

test("builders that read live state are never probed for their RPC", () => {
  let called = 0;
  assert.equal(registry._backingRpc({ to: async () => { called += 1; return { rpc: "X.y" }; } }), null);
  assert.equal(called, 0);
});

test("an absence after a refused or failed read is not accepted", () => {
  const record = [refused("workflow list"), recordOf("os_rpc_call", "read", { ok: false, error: "projectId is required" }, "rpc:ProjectsRpc")];
  assert.ok(claimCheck("You don't have any saved workflows right now.", record));
  assert.ok(claimCheck("There are no workflows saved.", [recordOf("os_rpc_call", "read", { ok: false, error: "boom" }, "rpc:WorkflowRpc")]));
});

test("an absence after a read of that kind that worked is fine", () => {
  const record = [recordOf("os_rpc_call", "read", { ok: false, error: "boom" }, "rpc:WorkflowRpc"), recordOf("os_rpc_call", "read", { ok: true, workflows: [] }, "rpc:WorkflowRpc")];
  assert.equal(claimCheck("You don't have any saved workflows right now.", record), null);
  assert.equal(claimCheck("You don't have any events today.", [recordOf("os_rpc_call", "read", { ok: true, events: [] }, "rpc:CalendarRpc")]), null);
  assert.equal(claimCheck("I couldn't check your workflows just now.", [refused("workflow list")]), null);
});

test("threadId \"this\" in an RPC call is the conversation making it", async () => {
  const { withThisThread } = await import("../src/server/ai/tools/AgentToolLoop.js");
  const call = { method: "AiAgentRpc.getContextUsage", params: { threadId: "this" } };
  assert.deepEqual(withThisThread("os_rpc_call", call, "avatar-live").params, { threadId: "avatar-live" });
  assert.equal(withThisThread("os_rpc_call", { method: "X.y", params: { threadId: "other" } }, "avatar-live").params.threadId, "other");
  assert.equal(withThisThread("run_shell_command", { params: { threadId: "this" } }, "avatar-live").params.threadId, "this");
});

test("a message reaches a conversation named by its title, never a new one", async () => {
  const { default: OsWorkflowService } = await import("../src/server/services/OsWorkflowService.js");
  const sent = [];
  const threads = [{ threadId: "t-1", title: "Corpus Garden" }, { threadId: "t-2", title: "Groceries" }, { threadId: "t-3", title: "Groceries" }];
  const agent = { _runAsOwner: (fn) => fn(), _storeForCurrentUser: () => ({ listThreads: async () => threads }), converse: async (threadId, text) => { sent.push({ threadId, text }); return {}; } };
  const service = new OsWorkflowService({ getService: async () => agent });
  const ok = await service.sendToThread({ title: "corpus garden", text: "water the tomatoes" });
  assert.equal(ok.threadId, "t-1");
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(sent[0]?.threadId, "t-1");
  assert.equal((await service.sendToThread({ title: "Nope", text: "x" })).code, "NOT_FOUND");
  assert.equal((await service.sendToThread({ title: "Groceries", text: "x" })).code, "AMBIGUOUS");
  assert.equal(sent.length, 1);
});

test("voice hints offer only what voice can run: a command it may not run becomes its RPC", () => {
  const grants = PROFILES.voice.grants;
  const hints = registry.runnableHints([{ id: "cmd:thread send", text: "x" }, { id: "cmd:workflow run", text: "y", best: true }, { id: "cmd:files read", text: "z" }], grants);
  assert.deepEqual(hints.map((h) => h.id), ["rpc:WorkflowRpc.sendToThread", "rpc:WorkflowRpc.run", "cmd:files read"]);
  assert.equal(hints[1].best, true);
  assert.deepEqual(registry.runnableHints([{ id: "cmd:thread send", text: "x" }], ["*"]).map((h) => h.id), ["cmd:thread send"]);
});

test("the Assistant may read its context and background work and set where it reaches you, nothing more", async () => {
  const { isAssistantSelfService } = await import("../src/core/agent-self-services.js");
  for (const id of ["AiAgentRpc.getContextUsage", "AiAgentRpc.compactThread", "AiAgentRpc.listJobs", "AiAgentRpc.getNotifySettings", "AiAgentRpc.setNotifySettings"]) {
    assert.equal(isAssistantSelfService(id), false, id);
  }
  for (const id of ["AiAgentRpc.saveThreadPermissionOverride", "AiAgentRpc.resumeToolApproval", "AiAgentRpc.deleteThread", "AiAgentRpc.controlSubAgent", "AIAgentService"]) {
    assert.equal(isAssistantSelfService(id), true, id);
  }
});

// 2026-12-06 test laptop round 5: "actually, change that back" after a notification-settings change
// undid an unrelated, older settings change. The last-turn line named nothing for a change with
// no id or path; it now says what a verified change set, so the undo has something to point at.
test("the last turn's verified change carries what it set", async () => {
  const { lastResultsLine } = await import("../src/server/ai/TurnHints.js");
  const line = lastResultsLine([{ role: "user", content: "don't let urgent requests break through" }, { role: "assistant", content: "Done.", toolActivity: [{
    toolName: "os", args: { cmd: "do rpc:AiAgentRpc.setNotifySettings", args: { urgentBreaksThrough: false } }, outcome: "executed",
    resultSummary: '{"ok":true,"verified":true,"settings":{"urgentBreaksThrough":false}}' }] }]);
  assert.match(line, /do rpc:AiAgentRpc\.setNotifySettings set \{"urgentBreaksThrough":false\}/);
  // A read is not a change: nothing is added for it.
  assert.equal(lastResultsLine([{ role: "assistant", content: "x", toolActivity: [{ toolName: "os", args: { cmd: "do rpc:AiAgentRpc.getNotifySettings", args: { a: 1 } }, outcome: "executed", resultSummary: '{"settings":{}}' }] }]), "");
});

test("context usage says how full in percent, and notify channels say what they are", async () => {
  const { default: AIAgentService } = await import("../src/server/services/AIAgentService.js");
  const usage = await AIAgentService.prototype.getContextUsage.call({
    _storeForCurrentUser: () => ({ getThread: async () => ({}), _loadAgentContextRows: async () => ({ summaryMessage: null, recent: [1, 2] }) }),
    _threadTurnConfig: async () => ({ model: "m" }), _contextWindowFor: async () => 200000, _compactionBudget: () => 150000,
    historyCompactor: { contextTokens: () => ({ tokens: 50000, estimated: false }) },
  }, "t");
  assert.equal(usage.percentFull, 25);
  assert.equal(usage.compactsAtPercent, 75);
  assert.match(usage.summary, /25% full.*75%/);
  const { DesktopChannel } = await import("../src/server/ai/notify/DesktopChannel.js");
  assert.match(String(new DesktopChannel(() => null).label || ""), /notification/i);
});

// 2026-12-05 test laptop corpus: "copy Ana's email address from contact.txt" put it on the voice card
// and said so (clip.copy-email, a false claim twice); "what is my latest email about?" opened
// Mail, as no hint named a mail read (mail.latest-subject, flaky). Each is now the clear best fit.
test("copying from a file and the latest email have a clear best-fit hint", async () => {
  const catalogue = await new AgentCatalogue().load();
  for (const [said, id] of [["copy Ana's email address from contact.txt in AppMageTest", "rpc:ClipboardRpc.write"], ["what is my latest email about?", "rpc:MailRpc.getMessages"]]) {
    const [first] = catalogue.suggest(said, { limit: 3 });
    assert.equal(first?.id, id, said);
    assert.ok(first.best, `${said}: ${id} is the best fit`);
  }
});

// 2026-12-06 test laptop round 6: "change that back" still ran the settings undo, the best-fit hint,
// over the last-turn line. An undo hint from another service is no longer the best fit.
test("an undo hint from another service than the last change is not the best fit", async () => {
  const { undoForLastChange } = await import("../src/server/ai/TurnHints.js");
  const undo = { id: "rpc:OSConfigurationRpc.undoSettingsChange", best: true, text: "u" };
  const other = { id: "rpc:AiAgentRpc.setNotifySettings", text: "s" };
  const turn = (cmd, args) => [{ role: "user", content: "x" }, { role: "assistant", content: "Done.", toolActivity: [{ toolName: "os", args: { cmd, args }, outcome: "executed", resultSummary: '{"ok":true,"result":{"ok":true,"verified":true}}' }] }];
  const r = undoForLastChange([undo, other], turn("do rpc:AiAgentRpc.setNotifySettings", { urgentBreaksThrough: false }), "actually, change that back");
  assert.deepEqual(r.found.map((f) => f.id), ["rpc:AiAgentRpc.setNotifySettings"]);
  assert.equal(r.found[0].best, false);
  assert.match(r.note, /AiAgentRpc\.setNotifySettings \{"urgentBreaksThrough":false\}/);
  // A setting changed by command stays with the settings undo; so does a request that is not an undo.
  assert.equal(undoForLastChange([undo], turn("do setting:windows.snapGrid", { value: true }), "undo that").found[0].best, true);
  assert.equal(undoForLastChange([undo], turn("do rpc:AiAgentRpc.setNotifySettings", {}), "what changed").found[0].best, true);
  assert.equal(undoForLastChange([undo], turn("do rpc:OSConfigurationRpc.setSetting", {}), "undo that").found[0].best, true);
});
