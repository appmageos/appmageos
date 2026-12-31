// A workflow that reads the person's mail, chats, calls, clipboard, Terminal or notifications does it with nobody
// watching, so the person approves those kinds when they approve the workflow, and a run gets exactly these. Reading
// what such a workflow or its run holds counts as reading the things themselves (PrivateReads.js).
//
// - AgentToolLoop.readsOf gives a run its ApprovedReads where a conversation has its AddressTrail: the same checks
//   judge both, and a kind that was not approved is always refused.
// - OsWorkflowService.holds says which kinds a call of WorkflowRpc brings: they come from the declarations
//   (`private`), never from a list of commands.
import { PRIVATE_KINDS, SOURCES, privateKindsOf } from "./PrivateReads.js";
import { realOperations } from "./RealOperation.js";
import { lineAsksPerson } from "./AsksPerson.js";

/** The operations that bring, or approve, what a workflow or a run of it holds (OsWorkflowService.reads). The others answer with names, states and times. */
export const HOLDING = Object.freeze(["WorkflowRpc.create", "WorkflowRpc.run", "WorkflowRpc.runShow", "WorkflowRpc.approve"]);

const RUN_THREAD = /^workflow-(?:run|dry)-/u;
/** The name a run's steps act under. */
export const runThread = (runId) => `workflow-${runId}`;
export const isRunThread = (threadId) => RUN_THREAD.test(String(threadId ?? ""));

/** What a run may read of the person's: the kinds its approval names. Same shape as an AddressTrail, for private reads only. */
export class ApprovedReads {
  constructor(kinds = []) { this.asked = new Set(kinds); }
  steers(kind) { return this.asked.has(kind) ? null : "a workflow without your approval"; }
}

/** "your mail, your chats and your notifications" */
export function kindsInWords(kinds) {
  const said = PRIVATE_KINDS.filter((kind) => kinds.includes(kind)).map((kind) => SOURCES[kind]);
  return said.length > 1 ? `${said.slice(0, -1).join(", ")} and ${said.at(-1)}` : said[0] || "";
}

const APPROVE = "WorkflowRpc.approve";

/**
 * What the question about approving a workflow must say: { approves } the kinds it will read from then on (UNKNOWN when
 * they can't be looked up), or { refused } why nobody is asked. Null for any other call. Only the method itself is
 * asked about, naming the stored version: a line in a script or in a plan could not say what the workflow reads. The
 * same holds for a line with any other call that asks the person (AsksPerson.js).
 */
export async function workflowApproval(toolName, args, { declarationOf }) {
  const lines = ["run_shell_command", "run_privileged"].includes(toolName) ? [args?.command, args?.script] : [];
  for (const line of lines) {
    const refused = line && await lineAsksPerson(line, { declarationOf });
    if (refused) return { refused };
  }
  for (const { id, params, code } of realOperations(toolName, args)) {
    const line = code !== undefined && await lineAsksPerson(code, { declarationOf });
    if (line) return { refused: line };
    if (id !== `rpc:${APPROVE}`) continue;
    const { approves = UNKNOWN, refused } = (await declarationOf(id, params ?? {})) || {};
    return refused ? { refused } : { approves };
  }
  return null;
}
export const UNKNOWN = "unknown";
export const approvedKindsReason = (kinds) => (kinds === UNKNOWN
  ? "What this workflow reads of your mail, chats, calls, clipboard, Terminal, notifications and browsing history could not be looked up. It will read it without asking again."
  : `Whenever this workflow runs, it reads ${kindsInWords(kinds)} without asking again.`);

/**
 * The kinds one step reads, for the validator: the same operations the step will run (CommandRegistry.resolve), each
 * by its declaration. A step whose operations can't be told before it runs counts with all its command may call; what
 * is still missing is refused when it runs.
 */
export function stepKinds({ commands, declarationOf }) {
  const of = (toolName, args) => privateKindsOf(toolName, args, { declarationOf, parts: true });
  const byId = async (id) => [(await declarationOf(id))?.private].filter(Boolean);
  return {
    script: (text) => of("run_shell_command", { command: text }),
    asksPerson: (text) => lineAsksPerson(text, { declarationOf }),
    command: async (cmd, args) => {
      const kinds = new Set();
      const add = (found) => { for (const kind of found) kinds.add(kind); };
      const looked = [];
      const readRpc = async (method, params) => { looked.push({ method, params }); throw new Error("Nothing is read while a workflow is checked."); };
      const out = await commands.resolve({ cmd, args }, { readRpc }).catch(() => null);
      for (const op of out?.ops || []) add(await of(op.tool, op.args));
      const path = out?.command || commands.parse(cmd).path;
      const entry = commands.catalogue?.byId ? commands.catalogue.get(path ? `cmd:${path}` : commands.entryRef(cmd)?.id) : null;
      if (entry) add(await byId(entry.id));
      if (!out?.ops) {
        for (const call of looked) add(await of("os_rpc_call", call));
        for (const method of entry?.calls || []) add(await byId(`rpc:${method}`));
      }
      return PRIVATE_KINDS.filter((kind) => kinds.has(kind));
    },
  };
}
