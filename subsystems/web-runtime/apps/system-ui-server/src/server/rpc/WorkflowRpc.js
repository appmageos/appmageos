// Workflows -- JSON files of OS-command steps that run with nobody watching. The same
// methods back `os-cfg workflow ...` and the Assistant's `os workflow ...` commands.
import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";
import { actorFrom, currentActor } from "../helpers/agent-actor.js";
import { currentThread } from "../helpers/settings-history.js";

const Id = z.string().min(1).max(64).describe("Workflow id (workflow list)");
const RunId = z.string().min(4).max(90).describe("Run id (workflow runs)");
const Workflow = z.record(z.unknown()).describe("The workflow as JSON: {name, sample?, limits?, steps: [...]}; see docs show agent.workflows");
const Json = z.record(z.unknown());

export default class WorkflowRpc extends BaseRpc {
  async service() {
    return this.appServer.getService("OsWorkflowService");
  }

  @rpcMethod({ destinations: { workflow: "none" }, permission: "system-only",
    risk: "read",
    description: "Check a workflow without saving it: its shape, every command and its arguments, template references, conditions, bounded loops and waits, unique ids and unreachable steps. Lists the approvals it needs. Each error names the step (at), the field and what was expected.",
    intents: ["check the workflow", "validate the workflow"],
    schema: z.object({ workflow: Workflow.optional(), id: Id.optional() }).strict(),
  })
  async validate({ workflow, id }) {
    return (await this.service()).validate(workflow ?? id);
  }

  @rpcMethod({ destinations: { workflow: "none", event: "none", context: "none", mocks: "none" }, permission: "system-only",
    risk: "read",
    description: "Run a workflow on a sample event with every command mocked: nothing is done or saved. Returns the path taken and the resolved input of each step. mocks: results by step id or command; answers: ask/agent answers by step id.",
    intents: ["try the workflow", "dry run the workflow"],
    schema: z.object({ workflow: Workflow.optional(), id: Id.optional(), event: Json.optional(), context: Json.optional(), mocks: Json.optional(), answers: z.record(z.string()).optional() }).strict(),
  })
  async dryRun({ workflow, id, event, context, mocks, answers }) {
    return (await this.service()).dryRun(workflow ?? id, { event, context, mocks, answers });
  }

  @rpcMethod({ destinations: { workflow: "fetch" }, permission: "system-only",
    risk: "local-write", loses: { replace: true }, check: "WorkflowRpc.show", checkInput: ["id"],
    description: "Save a workflow once it validates (nothing is saved when it does not). A schedule in it ({every, on, at}) makes it a standing job. A new or changed workflow's changes and schedule wait for WorkflowRpc.approve.",
    intents: ["create a workflow", "save the workflow", "automate this"],
    schema: z.object({ workflow: Workflow, replace: z.boolean().optional().describe("Replace the workflow with the same id") }).strict(),
  })
  async create({ workflow, replace }) {
    return (await this.service()).create(workflow, { replace: replace === true, by: this.context?.identity?.appId || null });
  }

  @rpcMethod({ permission: "system-only",
    asksPerson: { command: "workflow approve <id>", says: async ({ id, digest }, server, t) => (await server.getService("OsWorkflowService")).approvalQuestion(id, digest, t) }, risk: "local-write", sensitive: true, check: "WorkflowRpc.show", checkInput: ["id"],
    description: "Approve a workflow's commands and scripts exactly as they are now, and what it reads of the person's mail, chats, calls, clipboard, Terminal, notifications and browsing history, so it may do it unattended. The person approves; any later change to its steps needs a new approval. digest (workflow show) says which version is meant.",
    intents: ["approve the workflow"],
    schema: z.object({ id: Id, digest: z.string().max(80).optional() }).strict(),
  })
  async approve({ id, digest }, context = {}) {
    // Only the os tool gets here for the Assistant, after its card (`asksPerson`): it must name the version the person saw.
    const byAssistant = Boolean(currentThread() || currentActor());
    return (await this.service()).approve(id, { by: this.context?.identity?.userId || null, digest: digest || null, byAssistant });
  }

  @rpcMethod({ permission: "system-only", risk: "read", everyday: true, description: "List saved workflows: id, name, number of steps, whether approved, and each schedule with its next run.", intents: ["my workflows", "list workflows", "my scheduled jobs"], schema: z.object({}).strict().optional() })
  async list() {
    return (await this.service()).list();
  }

  @rpcMethod({ permission: "system-only", risk: "read", description: "Show one saved workflow (its JSON and approval).", schema: z.object({ id: Id }).strict() })
  async show({ id }) {
    return (await this.service()).show(id);
  }

  @rpcMethod({ permission: "system-only", risk: "destructive", check: "WorkflowRpc.list", description: "Delete a saved workflow (refused while it has unfinished runs). Its run history is kept until retention removes it.", intents: ["delete the workflow"], schema: z.object({ id: Id }).strict() })
  async remove({ id }) {
    return (await this.service()).remove(id);
  }

  @rpcMethod({ destinations: { event: "fetch", context: "fetch" }, permission: "system-only",
    risk: "local-write", evidence: "result",
    description: "Run a saved, approved workflow with an event and context. Waits up to waitMs (default 4000) and returns the run's status; workflow run show <runId> follows it.",
    intents: ["run the workflow", "start the workflow"],
    schema: z.object({ id: Id, event: Json.optional(), context: Json.optional(), waitMs: z.number().int().min(0).max(60000).optional() }).strict(),
  })
  async run({ id, event, context, waitMs }) {
    return (await this.service()).run(id, { event: event || {}, context: context || {}, trigger: { kind: "manual" }, waitMs });
  }

  @rpcMethod({ permission: "system-only", risk: "local-write", check: "WorkflowRpc.runShow", checkInput: ["runId"], description: "Pause a run between steps (a waiting run keeps its place).", schema: z.object({ runId: RunId }).strict() })
  async pause({ runId }) {
    return (await this.service()).pause(runId);
  }

  @rpcMethod({ permission: "system-only", risk: "local-write", check: "WorkflowRpc.runShow", checkInput: ["runId"], description: "Resume a paused run, or answer a run waiting on an ask step.", schema: z.object({ runId: RunId, answer: z.string().max(2000).optional() }).strict() })
  async resume({ runId, answer }) {
    return (await this.service()).resume(runId, { answer });
  }

  @rpcMethod({ permission: "system-only", risk: "local-write", check: "WorkflowRpc.runShow", checkInput: ["runId"], description: "Cancel a run that has not finished.", intents: ["stop the workflow", "cancel the run"], schema: z.object({ runId: RunId }).strict() })
  async cancel({ runId }) {
    return (await this.service()).cancel(runId);
  }

  @rpcMethod({ permission: "system-only", risk: "read", description: "Run history, newest first: status, steps, the last step and any error.", intents: ["workflow history", "did the workflow run"], schema: z.object({ workflowId: Id.optional(), active: z.boolean().optional(), status: z.enum(["running", "waiting", "waiting-input", "paused", "succeeded", "failed", "cancelled"]).optional(), since: z.string().max(40).optional().describe("ISO time: runs started at or after it"), limit: z.number().int().min(1).max(200).optional() }).strict().optional() })
  async runs(params = {}) {
    return (await this.service()).runs(params || {});
  }

  @rpcMethod({ permission: "system-only", risk: "read", description: "One run's record: each step with its input, result, time and outcome (secrets redacted). full: every step, not only the last 60.", schema: z.object({ runId: RunId, full: z.boolean().optional() }).strict() })
  async runShow({ runId, full }) {
    return (await this.service()).runShow(runId, { full: full === true });
  }

  @rpcMethod({ destinations: { data: "none" }, permission: "system-only",
    risk: "local-write", evidence: "result",
    description: "Send a message (and data) into an Assistant conversation, named by threadId or by its exact title; it is queued and handled like any wake-up. For workflow steps and for \"send this to my <title> conversation\".",
    intents: ["tell the conversation", "send to the thread", "send this to my assistant conversation called", "add a note to my conversation"],
    schema: z.object({ threadId: z.string().min(1).max(200).optional(), title: z.string().min(1).max(120).optional(), text: z.string().min(1).max(8000), data: z.unknown().optional() }).strict(),
  })
  async sendToThread({ threadId, title, text, data }) {
    return (await this.service()).sendToThread({ threadId, title, text, data });
  }

  @rpcMethod({ destinations: { data: "none" }, permission: "system-only",
    risk: "local-write", evidence: "result",
    description: "Start a new Assistant conversation with a title, an agenda and data; the Assistant starts on it at once. Returns its threadId.",
    intents: ["start a conversation about", "open a new thread"],
    schema: z.object({ title: z.string().min(1).max(120), agenda: z.string().min(1).max(8000), data: z.unknown().optional() }).strict(),
  })
  async newThread({ title, agenda, data }, context = {}) {
    const byAssistant = Boolean(currentThread() || currentActor() || actorFrom(context?.actor));
    return (await this.service()).newThread({ title, agenda, data, byAssistant, from: currentThread() || (byAssistant && context?.thread) || null });
  }
}
