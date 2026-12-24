// A call that starts work in another conversation. That conversation acts by itself, with its own permissions,
// so the person decides about work for one that exists, and a run that cannot ask starts none. A new one gets the
// permissions of the conversation that starts it (AIAgentService.inheritPermissions).
// A new way to hand work to a conversation is added here; tests/other-conversation.test.js compares this list
// with the code that starts a turn.
import { namedOsCfg, osCfgCommand, rpcCallOf } from "../commands/cli/osCfgCommand.js";
import { RPC_TOOLS, realOperations } from "./RealOperation.js";
import { parseCommandLine } from "./ShellLine.js";

const VOICE = "avatar-live";

/** Operation -> the conversation its inputs name ({ threadId } or { title }), or { starts: true } for a new one. */
export const HANDS_OVER = Object.freeze({
  "rpc:WorkflowRpc.sendToThread": (params) => ({ threadId: params?.threadId, title: params?.title }),
  "rpc:WorkflowRpc.newThread": () => ({ starts: true }),
  "cli:thread send": (argv) => namedInLine(argv),
  "cli:thread new": () => ({ starts: true }),
  "app:org.appmage.Agent:agent.voice.send": () => ({ threadId: VOICE }),
});

/** The conversation `thread send [id] [text] [--title t] [--data d]` names: an id comes before a title. {} when an option is not one of these. */
function namedInLine(argv) {
  const words = argv.slice(argv.indexOf("send") + 1), given = {}, plain = [];
  for (let at = 0; at < words.length; at += 1) {
    const [, option, joined] = /^(--[a-z]+)(?:=([^]*))?$/u.exec(words[at]) || [];
    if (["--title", "--data"].includes(option)) given[option] = joined ?? words[at += 1];
    else if (words[at].startsWith("-")) return {};
    else plain.push(words[at]);
  }
  return plain.length ? { threadId: plain[0] } : { title: given["--title"] };
}

const targetOf = (id, params) => (Object.hasOwn(HANDS_OVER, id || "") ? HANDS_OVER[id](params) : null);

/** An os-cfg line's words can be read two ways, so it is never taken to name the caller's own conversation. */
function ofLine(argv) {
  const call = rpcCallOf(argv);
  const found = call ? handedOver("os_rpc_call", call) : [targetOf(`cli:${osCfgCommand(argv)?.path.join(" ")}`, argv)].filter(Boolean);
  return found.map((target) => ({ ...target, line: true }));
}

function handedOver(toolName, args) {
  if (toolName === "manage_triggers") return (args?.action || "create") === "create" && args?.targetThreadId && args.targetThreadId !== "new" ? [{ threadId: args.targetThreadId }] : [];
  if (toolName === "run_shell_command") return parseCommandLine(String(args?.command ?? "")).commands.filter(({ argv }) => argv.length && namedOsCfg(argv[0])).flatMap(({ argv }) => ofLine(argv));
  if (!RPC_TOOLS.has(toolName) && toolName !== "os_semantic_ui") return [];
  return realOperations(toolName, args).map(({ id, params }) => targetOf(id, params)).filter(Boolean);
}

/**
 * null when the call hands nothing to another conversation. `starts`: a new one; else `name`: what the person
 * knows the existing one by.
 * @returns {Promise<{ starts?: true, name?: string|null }|null>}
 */
export async function otherConversation(toolName, args, { threadId = null, titleOf = async () => null } = {}) {
  const targets = handedOver(toolName, args).filter((target) => target.line || !target.threadId || target.threadId !== threadId);
  if (!targets.length) return null;
  const sent = targets.find((target) => !target.starts);
  if (!sent) return { starts: true };
  const title = sent.threadId ? await Promise.resolve(titleOf(sent.threadId)).catch(() => null) : sent.title;
  return { name: String(title || sent.threadId || "").replace(/\s+/gu, " ").trim().slice(0, 120) || null };
}

/** The decision for such a call, from the one the profile gives: never looser than that one. */
export function forOtherConversation(found, conversation, mode) {
  if (!conversation || found.decision === "deny") return found;
  if (mode === "locked") return { decision: "deny", source: "gate", reason: "Starts work in another conversation. This run cannot ask you, so it was not done." };
  if (conversation.starts) return found;
  const to = conversation.name ? `your conversation "${conversation.name}"` : "another conversation";
  // `onlyConversation`: nothing else about the call is the person's to decide (a workflow they approved covers it).
  return { ...found, decision: "ask", source: "gate", everyTime: true, conversation, ...(found.source === "gate" ? {} : { onlyConversation: true }),
    reason: `Gives work to ${to}, which then acts by itself.${found.source === "gate" && found.reason ? ` ${found.reason}` : ""}` };
}
