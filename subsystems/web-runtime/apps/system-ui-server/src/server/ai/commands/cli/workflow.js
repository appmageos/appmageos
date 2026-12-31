// Workflows (JSON files of OS-command steps that run unattended) and the two thread
// commands a workflow uses to hand work to a conversation, one definition for os-cfg and the
// Assistant's `os` tool (CliGroup.js). Each is one WorkflowRpc method. The Assistant gives a
// workflow as JSON; os-cfg also reads it, and --event/--context/--data, from a file (- for stdin),
// in its actions (os-cfg.js).
import { z } from "zod";
import { defineCliGroup, asksAgain } from "./CliGroup.js";

const obj = z.record(z.any());
// The workflow as an object, or as JSON text (from a shell or a file's contents).
const workflowArg = z.union([obj, z.string().min(2)]).describe("The workflow JSON (see docs show agent.workflows)");

function asObject(value, name) {
  if (value === undefined || value === null || typeof value === "object") return { value };
  try {
    const parsed = JSON.parse(value);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return { value: parsed };
  } catch { /* reported below */ }
  return { error: { result: { ok: false, code: "INVALID_ARGS", error: `${name} must be a JSON object.` } } };
}

const withWorkflow = (method, a, extra = {}) => {
  const parsed = asObject(a.workflow, "workflow");
  if (parsed.error) return parsed.error;
  if (!parsed.value && !a.id) return { result: { ok: false, code: "INVALID_ARGS", error: "Give a workflow id, or the workflow JSON as workflow." } };
  return { rpc: method, params: { ...(parsed.value ? { workflow: parsed.value } : { id: a.id }), ...extra } };
};

const runId = z.string().min(4).describe("Run id (workflow runs)");

export const WORKFLOW_CLI = defineCliGroup({
  namespace: "workflow",
  description: "Workflows: saved OS-command steps that run unattended (validate, dry-run, approve, run, history)",
  docs: "agent.workflows",
  commands: {
    create: { allowance: asksAgain("decides or runs a set of steps, each of which can be anything"), risk: "local-write", effect: { effect: "change", target: (a) => `workflow:${a?.workflow?.id || a?.workflow?.name || ""}` },
      description: "Save a workflow once it validates (a schedule makes it a standing job); runs once approved",
      intents: ["create a workflow", "automate this", "every time this happens do", "do this each monday morning", "do this every week"],
      args: z.object({ workflow: workflowArg, replace: z.boolean().optional() }),
      positional: ["workflow"],
      examples: [{ args: { workflow: { name: "Morning brightness", steps: [{ id: "now", do: "setting:display.brightness" }, { notify: "Brightness is {{steps.now.result}}" }] } } }],
      to: (a) => {
        const parsed = asObject(a.workflow, "workflow");
        return parsed.error || { rpc: "WorkflowRpc.create", params: { workflow: parsed.value, ...(a.replace ? { replace: true } : {}) } };
      },
    },
    validate: { risk: "read", effect: { effect: "read" },
      description: "Check a workflow (JSON or saved id): errors name the step, field and what fits; lists approvals",
      args: z.object({ id: z.string().optional(), workflow: workflowArg.optional() }),
      positional: ["id"],
      to: (a) => withWorkflow("WorkflowRpc.validate", a),
    },
    "dry-run": { risk: "read", effect: { effect: "read" },
      description: "Run a workflow on a sample event with commands mocked; shows the path and each step's input",
      intents: ["try the workflow", "dry run the workflow"],
      args: z.object({ id: z.string().optional(), workflow: workflowArg.optional(), event: obj.optional(), context: obj.optional(), mocks: obj.optional(), answers: z.record(z.string()).optional() }),
      positional: ["id"],
      to: (a) => withWorkflow("WorkflowRpc.dryRun", a, { ...(a.event ? { event: a.event } : {}), ...(a.context ? { context: a.context } : {}), ...(a.mocks ? { mocks: a.mocks } : {}), ...(a.answers ? { answers: a.answers } : {}) }),
    },
    approve: { allowance: asksAgain("decides or runs a set of steps, each of which can be anything"), risk: "local-write", effect: { effect: "change", target: (a) => `workflow:${a?.id}` },
      description: "Ask the person to approve what a workflow does and reads, so it may run unattended",
      args: z.object({ id: z.string().min(1) }),
      positional: ["id"],
      examples: [{ cmd: "workflow approve file-invoices" }],
      rpcs: ["WorkflowRpc.approve"],
      // The person approves the version their card is about, not one that replaces it meanwhile.
      to: async (a, ctx) => {
        const shown = await ctx?.readRpc?.("WorkflowRpc.show", { id: a.id }).catch(() => null);
        return { rpc: "WorkflowRpc.approve", params: { id: a.id, ...(shown?.digest ? { digest: shown.digest } : {}) } };
      },
    },
    run: { allowance: asksAgain("decides or runs a set of steps, each of which can be anything"), risk: "local-write", effect: { effect: "destructive", target: (a) => `workflow:${a?.id}` },
      description: "Run a saved, approved workflow with an event and context; returns the run's status",
      intents: ["run the workflow"],
      args: z.object({ id: z.string().min(1), event: obj.optional(), context: obj.optional(), waitMs: z.number().int().min(0).max(60000).optional() }),
      flags: { waitMs: "--wait-ms <ms>" },
      positional: ["id"],
      examples: [{ cmd: "workflow run file-invoices", args: { event: { file: { path: "~/Downloads/a.pdf", name: "a.pdf" } } } }],
      to: (a) => ({ rpc: "WorkflowRpc.run", params: { id: a.id, ...(a.event ? { event: a.event } : {}), ...(a.context ? { context: a.context } : {}), ...(a.waitMs !== undefined ? { waitMs: a.waitMs } : {}) } }),
    },
    list: { risk: "read", effect: { effect: "read" }, description: "Saved workflows (automations): name, steps, whether approved, schedule and next run", intents: ["my workflows", "what workflows do I have saved", "my saved automations", "my scheduled jobs", "what runs on a schedule"], to: () => ({ rpc: "WorkflowRpc.list", params: {} }) },
    show: { risk: "read", effect: { effect: "read" }, description: "One saved workflow's steps (what it does) and approval", intents: ["what does my workflow do", "show me the workflow", "explain the workflow"], args: z.object({ id: z.string().min(1) }), positional: ["id"], examples: [{ cmd: "workflow show file-invoices" }], to: (a) => ({ rpc: "WorkflowRpc.show", params: { id: a.id } }) },
    delete: { risk: "destructive", effect: { effect: "destructive", target: (a) => `workflow:${a?.id}` }, description: "Delete a saved workflow", args: z.object({ id: z.string().min(1) }), positional: ["id"], examples: [{ cmd: "workflow delete file-invoices" }], to: (a) => ({ rpc: "WorkflowRpc.remove", params: { id: a.id } }) },
    pause: { allowance: asksAgain("decides or runs a set of steps, each of which can be anything"), risk: "local-write", effect: { effect: "change" }, description: "Pause a run between steps", args: z.object({ runId }), positional: ["runId"], examples: [{ cmd: "workflow pause run-20261206101500-1a2b3c4d" }], to: (a) => ({ rpc: "WorkflowRpc.pause", params: { runId: a.runId } }) },
    resume: { allowance: asksAgain("decides or runs a set of steps, each of which can be anything"), risk: "local-write", effect: { effect: "change" },
      description: "Resume a paused run, or answer a run waiting on an ask step",
      args: z.object({ runId, answer: z.string().optional() }),
      flags: { answer: "--answer <text>" },
      positional: ["runId"],
      examples: [{ cmd: "workflow resume run-20261206101500-1a2b3c4d", args: { answer: "yes" } }],
      to: (a) => ({ rpc: "WorkflowRpc.resume", params: { runId: a.runId, ...(a.answer !== undefined ? { answer: a.answer } : {}) } }),
    },
    cancel: { allowance: asksAgain("decides or runs a set of steps, each of which can be anything"), risk: "local-write", effect: { effect: "change" }, description: "Cancel an unfinished run", args: z.object({ runId }), positional: ["runId"], examples: [{ cmd: "workflow cancel run-20261206101500-1a2b3c4d" }], to: (a) => ({ rpc: "WorkflowRpc.cancel", params: { runId: a.runId } }) },
    runs: { risk: "read", effect: { effect: "read" },
      description: "Run history, newest first (status, last step, error)",
      intents: ["did the workflow run", "workflow history"],
      args: z.object({ workflowId: z.string().optional(), active: z.boolean().optional(), status: z.enum(["running", "waiting", "waiting-input", "paused", "succeeded", "failed", "cancelled"]).optional(), since: z.string().optional().describe("ISO time"), limit: z.number().int().min(1).max(200).optional() }),
      positional: ["workflowId"],
      flags: { since: "--since <time>", status: "--status <status>" },
      to: (a) => ({ rpc: "WorkflowRpc.runs", params: a }),
    },
    "run show": { risk: "read", effect: { effect: "read" },
      description: "One run's steps: input, result, time and outcome of each",
      args: z.object({ runId, full: z.boolean().optional() }),
      positional: ["runId"],
      examples: [{ cmd: "workflow run show run-20261206101500-1a2b3c4d" }],
      to: (a) => ({ rpc: "WorkflowRpc.runShow", params: { runId: a.runId, ...(a.full ? { full: true } : {}) } }),
    },
  },
});

export const THREAD_CLI = defineCliGroup({
  namespace: "thread",
  description: "Hand work to an Assistant conversation (from a workflow or a watch)",
  docs: "agent.workflows",
  commands: {
    send: { allowance: asksAgain("starts or steers another conversation that acts by itself"), risk: "local-write", effect: { effect: "change" },
      description: "Send a message (and data) into a conversation, by threadId or exact title",
      intents: ["tell the conversation", "send it to the thread", "send this to my conversation called"],
      args: z.object({ threadId: z.string().min(1).optional(), title: z.string().min(1).optional(), text: z.string().min(1), data: z.any().optional() }),
      positional: ["threadId", "text"],
      insteadOf: { threadId: "title" },
      flags: { title: "--title <title>" },
      examples: [{ cmd: 'thread send --title "Garden jobs" "Water the tomatoes on Friday"' }, { args: { threadId: "thread-123", text: "A new invoice was filed", data: { file: "~/Documents/Invoices/a.pdf" } } }, { args: { title: "Garden jobs", text: "Water the tomatoes on Friday" } }],
      to: (a) => ({ rpc: "WorkflowRpc.sendToThread", params: { ...(a.threadId ? { threadId: a.threadId } : {}), ...(a.title ? { title: a.title } : {}), text: a.text, ...(a.data !== undefined ? { data: a.data } : {}) } }),
    },
    new: { allowance: asksAgain("starts or steers another conversation that acts by itself"), risk: "local-write", effect: { effect: "change" },
      description: "Start a new conversation with a title, an agenda and data; the Assistant starts on it",
      intents: ["start a conversation about", "open a new thread for"],
      args: z.object({ title: z.string().min(1), agenda: z.string().min(1), data: z.any().optional() }),
      flags: { title: "--title <title>", agenda: "--agenda <text>" },
      examples: [{ args: { title: "Invoice a.pdf", agenda: "Check the totals against the order and tell me if they differ", data: { file: "~/Documents/Invoices/a.pdf" } } }],
      to: (a) => ({ rpc: "WorkflowRpc.newThread", params: { title: a.title, agenda: a.agenda, ...(a.data !== undefined ? { data: a.data } : {}) } }),
    },
  },
});
