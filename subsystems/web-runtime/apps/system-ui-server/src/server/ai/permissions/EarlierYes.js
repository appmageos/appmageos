// The one answer to "does an earlier yes cover this call?" (security review 2026-12-17: the 15-minute grant had a
// check of its own, which did not know the protected files, so a yes to one `cat` let another read a private key).
// Every path comes through here: a profile's own and remembered rules (allowedByRules, from PermissionEngine.js), and
// what was said in the conversation, for a while or up front (earlierYes, from the tool loop).
import { asksEachTime, matchRules, privilegedRuleFor, timedGroupCovers, unsandboxedRulesFor } from "./PermissionProfiles.js";

const FILE_KINDS = ["fileRead", "fileWrite"];
/** Whether the answer "ask" or "deny" comes from a rule that protects a file. */
export const asksForAFile = (permission) => permission?.protectedFile === true || FILE_KINDS.includes(permission?.rule?.kind);

/**
 * The allow rule of these rules that covers the call, or null. Outside the sandbox and as administrator that can only
 * be a built-in one that shows the state of the system.
 */
export function allowedByRules(profile, toolName, args, { homeDir = "/", files = null } = {}) {
  const match = matchRules(profile, toolName, args, { homeDir, files });
  if (match && match.action !== "allow") return null;
  if (toolName === "run_shell_command" && args?.unsandboxed === true) return unsandboxedRulesFor(profile, args.command, { cwd: args.cwd })?.[0] || null;
  if (toolName === "run_privileged") {
    const own = privilegedRuleFor(profile, args);
    return own?.action === "allow" ? own.rule : null;
  }
  return match?.rule || null;
}

/**
 * Whether a yes given earlier in this conversation answers a call the rules left open ("ask" or "review").
 *
 * @param {object} permission     what decidePermission said about this call
 * @param {object} profile        the conversation's profile: its protected files hold here too
 * @param {object[]} timed        the rules of the live "Allow for 15 minutes" answers
 * @param {Function} upFront      (gate) => the approval given up front for this very call, or null
 * @param {Function} folder       () => whether a yes for this task covers the folder of the file it changes (ReplacedFiles.js)
 * @returns {{source:"timed"|"pre-approved"|"folder"}|null}
 */
export function earlierYes({ toolName, args, permission, operationRisk = null, profile = null, timed = [], upFront = () => null, folder = () => false, homeDir = "/" }) {
  if (!["ask", "review"].includes(permission?.decision) || permission.everyTime) return null;
  const gate = permission.source === "gate";
  if (!gate && timedYes({ toolName, args, permission, operationRisk, profile, timed, homeDir })) return { source: "timed" };
  // Only what is asked for its class: a rule, a protected file or a place outside the home folder is asked about by itself.
  if (["risk", "category"].includes(permission.source) && folder()) return { source: "folder" };
  return upFront(gate) ? { source: "pre-approved" } : null;
}

function timedYes({ toolName, args, permission, operationRisk, profile, timed, homeDir }) {
  if (!timed.length || permission.outward || asksForAFile(permission) || asksEachTime(toolName, operationRisk?.risk)) return false;
  // An allowance given inside the sandbox never covers a run outside it.
  const rules = toolName === "run_shell_command" && args?.unsandboxed === true ? timed.filter((rule) => rule.scope === "unsandboxed") : timed;
  const files = operationRisk?.files;
  // A file outside the person's folders, or one that could not be read from the call, needs a yes that names the place.
  if (operationRisk?.outside || operationRisk?.unreadable) return Boolean(allowedByRules({ id: "timed", name: "timed", rules: rules.filter((rule) => FILE_KINDS.includes(rule.kind)) }, toolName, args, { homeDir, files }));
  // A group's allowance never answers for what the person's own rule asks about, nor for an
  // operation whose own risk says it needs the administrator.
  if (!["rule", "saved-rule"].includes(permission.source) && operationRisk?.risk !== "privileged"
    && rules.some((rule) => timedGroupCovers(rule, toolName, args, { homeDir, files }))) return true;
  const protectedFiles = (profile?.rules || []).filter((rule) => FILE_KINDS.includes(rule.kind) && rule.action !== "allow");
  return Boolean(allowedByRules({ id: "timed", name: "timed", rules: [...protectedFiles, ...rules.filter((rule) => !rule.group)] }, toolName, args, { homeDir, files }));
}
