// One permission decision for one proposed tool call.
//
// Order (design §20.1; the hard exclusion list runs before this, in the tool loop):
//   0. a file the call may never touch (PathGate.js: the Assistant's own settings, a link that
//      leads to a stricter place)                            -> deny, with what to do instead
//   1. the profile's deny rules                              -> deny (always wins)
//   2. sensitive operations (credentials, the agent's own access) and operations that run
//      arbitrary code (runsCode: a terminal's input, exec) or put the camera into a recording (usesCamera) -> ask the user, every mode
//      A call that needs a person's yes each time (AsksPerson.js) comes before all of these.
//      So do the person's mail, chats, clipboard and terminal once somebody else's text is in the conversation and
//      they did not ask for them themselves (PrivateReads.js).
//   3. the profile's ask rules (written by the user)         -> ask the user, every mode
//      A file outside the person's folders, or one that could not be read from the call, is open
//      too: no allow rule for the operation, saved yes or "it only reads" covers it.
//      So is a web address the Assistant wrote itself (Destinations.js); only a url rule covers it.
//   4. the profile's allow rules                             -> allow (final, whatever the class)
//   5. a saved "always allow/deny" rule                      -> allow / ask
//   6. tools that never need approval; reads inside the user's scope -> allow
//   7. the RPC's risk class, through the profile's riskDefaults
//   8. the tool's category, through the profile's fallback, else the global policy
// Whatever is still open goes by the run mode:
//   assisted -- the user (approval card)
//   auto     -- the reviewer ("review"), including destructive, unsandboxed and administrator
//               actions; an administrator action still needs the user's password unless a
//               window they opened with it is active (option A; the tool loop checks)
//   locked   -- deny (unattended runs)
// Work for another conversation (OtherConversation.js) comes on top of all this: the person decides about an existing
// one whatever the profile, rules and mode say, and locked starts none.
// Nothing allowed here is asked again: a privileged action the profile or reviewer allows
// costs at most the password.
import path from "path";
import { namesClimbingPath } from "./CommandFolder.js";
import { allowedByRules } from "./EarlierYes.js";
import { privateReadReason } from "./PrivateReads.js";
import { approvedKindsReason } from "./WorkflowReads.js";
import { forOtherConversation } from "./OtherConversation.js";
import { BUILT_IN_PROFILES, isShippedRule, matchRules, namesNoCommand, privilegedRuleFor } from "./PermissionProfiles.js";

const DEFAULT_PROFILE = BUILT_IN_PROFILES[0];
const POLICY_TO_DECISION = { auto: "allow", approval: "ask", allow: "allow", ask: "ask", deny: "deny" };

/**
 * @param {object} input
 * @param {string} input.toolName
 * @param {object} input.args
 * @param {{homeDir:string, extraRoots?:string[]}} input.scope
 * @param {{risk:string, sensitive?:boolean, runsCode?:boolean, usesCamera?:boolean, refused?:string, outside?:string, unreadable?:boolean, address?:string, privateRead?:{kind:string, source:string}, conversation?:object, approves?:string[]}|null} [input.operationRisk]
 * @param {object} [input.policy] - the thread's resolved category policy, plus .profile / .mode
 * @param {{matches?:Function}} [input.approvalStore]
 * @param {(toolName:string)=>boolean} [input.requiresApproval]
 * @param {Record<string,string>} [input.categoryOf] - tool -> permission category
 * @returns {{decision:"allow"|"ask"|"deny"|"review", source:string, rule?:object, reason?:string, category?:string, outward?:boolean}}
 */
export function decidePermission(input) {
  return forOtherConversation(decide(input), input.operationRisk?.conversation, input.policy?.mode || "assisted");
}

function decide({ toolName, args = {}, scope = {}, operationRisk = null, policy = null, approvalStore = null, requiresApproval = () => true, categoryOf = {} }) {
  const profile = policy?.profile || DEFAULT_PROFILE;
  const mode = policy?.mode || "assisted";
  const homeDir = scope.homeDir || "/";
  const risk = operationRisk?.risk || null;
  const match = matchRules(profile, toolName, args, { homeDir, files: operationRisk?.files });
  const ruleRef = (m) => ({ kind: m.rule.kind, pattern: m.rule.pattern, action: m.rule.action, ...(m.rule.note ? { note: m.rule.note } : {}), profile: profile.id });

  // A wake-up starts the Assistant later, by itself: making one is the person's decision, never the reviewer's.
  const persons = toolName === "manage_triggers" && (args?.action || "create") === "create";
  const finish = (result) => applyMode(persons ? { ...result, source: "gate" } : result, mode, risk);

  if (operationRisk?.refused) return { decision: "deny", source: "gate", reason: operationRisk.refused };
  if (match?.action === "deny") return { decision: "deny", source: "rule", rule: ruleRef(match), reason: `Denied by the "${profile.name}" profile rule ${match.rule.kind} "${match.rule.pattern}"` };
  // A protected file an RPC call reads or writes (its declared paths): asked each time.
  if (match?.action === "ask" && match.everyTime) return finish({ decision: "ask", source: "rule", rule: ruleRef(match), everyTime: true, reason: `Touches a file the "${profile.name}" profile protects (${match.rule.pattern})` });
  // A command asking to run outside the sandbox (design §17): allowed only by an
  // unsandboxed allow rule for every part; otherwise it is open like any
  // other action: the user in Assisted, the reviewer in Auto, refused in Locked.
  if (toolName === "run_shell_command" && args?.unsandboxed === true) {
    const rule = allowedByRules(profile, toolName, args, { homeDir, files: operationRisk?.files });
    if (rule && risk !== "privileged" && !operationRisk?.sensitive) return { decision: "allow", source: "rule", rule: { kind: "command", pattern: rule.pattern, action: "allow", scope: "unsandboxed", profile: profile.id } };
    if (match?.action === "ask") return finish({ decision: "ask", source: "rule", rule: ruleRef(match), reason: "Runs outside the sandbox, with your full access." });
    return finish({ decision: "ask", source: "unsandboxed", reason: "Runs outside the sandbox, with your full access." });
  }
  // run_privileged (design §17): the profile decides whether the Assistant may
  // *ask* to run the command as root; the password (Root1 + polkit) decides whether it runs.
  // Open, it goes by the mode: the user in Assisted; in Auto the reviewer, who reads the whole script and
  // compares it with the plain words the person is shown; refused in Locked. An allow rule skips the approval card only
  // while an administrator grant from your password is active (the tool loop checks).
  if (toolName === "run_privileged") {
    const own = privilegedRuleFor(profile, args);
    const ref = own ? { kind: "command", pattern: own.rule.pattern, action: own.action, scope: "privileged", profile: profile.id } : undefined;
    if (own?.action === "deny") return { decision: "deny", source: "rule", rule: ref, reason: `Denied by the "${profile.name}" profile's privileged rule "${own.rule.pattern}"` };
    if (mode === "locked") return { decision: "deny", source: "privileged", reason: "Runs as administrator, and this run cannot ask you." };
    if (allowedByRules(profile, toolName, args, { homeDir, files: operationRisk?.files })) return { decision: "allow", source: "rule", rule: ref };
    return finish({ decision: "ask", source: own ? "rule" : "privileged", ...(ref ? { rule: ref } : {}), ...(match?.action === "ask" && ["fileRead", "fileWrite"].includes(match.rule.kind) ? { protectedFile: true } : {}), reason: "Runs as administrator (root)." });
  }
  // A call that needs a person's yes each time (`asksPerson` on the method, core/asks-person.js): this one, with these inputs.
  if (operationRisk?.asksPerson) {
    const { approves } = operationRisk;
    return { decision: mode === "locked" ? "deny" : "ask", source: "gate", everyTime: true, asksPerson: operationRisk.asksPerson, ...(approves?.length ? { approves } : {}),
      reason: approves?.length ? approvedKindsReason(approves) : "This always asks you." };
  }
  // Approving a workflow that reads the person's things: theirs to decide in every mode, and the card says what it reads.
  if (operationRisk?.approves?.length) return { decision: mode === "locked" ? "deny" : "ask", source: "gate", approves: operationRisk.approves, reason: approvedKindsReason(operationRisk.approves) };
  if (operationRisk?.sensitive) return { decision: mode === "locked" ? "deny" : "ask", source: "gate", reason: "Touches credentials or the Assistant's own access." };
  // Security review 2026-12-07: typing into a terminal (or exec in a machine) runs anything,
  // os-cfg calls closed to the Assistant among them. The person decides each time, never the
  // Auto reviewer or a profile's class default.
  if (operationRisk?.runsCode) return { decision: mode === "locked" ? "deny" : "ask", source: "gate", reason: "Runs commands of its own (a terminal or a machine's shell)." };
  if (operationRisk?.usesCamera) return { decision: mode === "locked" ? "deny" : "ask", source: "gate", reason: "Your camera's picture will be in the recording." };
  if (operationRisk?.privateRead) return { decision: mode === "locked" ? "deny" : "ask", source: "gate", privateRead: operationRisk.privateRead, reason: privateReadReason(operationRisk.privateRead) };
  if (match?.action === "ask") return finish({ decision: "ask", source: "rule", rule: ruleRef(match), reason: match.why ? `${match.why} (${match.rule.pattern})` : undefined });
  // The file tools open the very path that was checked; a command or an RPC gets it as written (CommandFolder.js).
  if (!["read_file", "list_directory", "search_files", "write_file", "edit_file", "delete_file", "grant_file_scope", "request_sandbox_access"].includes(toolName) && namesClimbingPath(toolName, args)) {
    return finish({ decision: "ask", source: "climbing-path", reason: "Names a path with \"..\", which can lead to another file than it reads." });
  }
  // Where the files are comes before what the operation may do. A file rule that names the place answers for it.
  if (operationRisk?.unreadable) return finish({ decision: "ask", source: "unreadable", reason: "Which files this touches could not be read from the command." });
  if (operationRisk?.outside && !(match?.action === "allow" && ["fileRead", "fileWrite"].includes(match.rule.kind))) {
    return finish({ decision: "ask", source: "scope", reason: `${operationRisk.outside} is outside your home folder and the folders this conversation may use.` });
  }
  // An address the Assistant wrote itself (Destinations.js): only a rule about addresses answers for it.
  if (operationRisk?.address && !(match?.action === "allow" && match.rule.kind === "url")) return finish({ decision: "ask", source: "address", outward: true, reason: `Opens a web address: ${operationRisk.address}.` });
  // A profile we ship lets its folders be edited; replacing what is already there still needs one yes for the task. A rule
  // the person made themselves is that yes.
  const own = operationRisk?.replaces && match?.action === "allow"
    ? matchRules({ ...profile, rules: (profile.rules || []).filter((rule) => !isShippedRule(rule)) }, toolName, args, { homeDir, files: operationRisk?.files }) : match;
  if (own?.action === "allow") return { decision: "allow", source: "rule", rule: ruleRef(own) };
  const shipped = match?.action === "allow";
  // An administrator RPC: open like any other action; its password is asked for
  // when it runs, unless a window from the user's password is open.
  if (risk === "privileged") return finish({ decision: "ask", source: "privileged", reason: "Needs administrator rights (your password)." });

  const typing = toolName === "shell_write_stdin"; // into a job that may run anywhere: no saved yes or "automatic" answers for it
  const saved = typing ? null : approvalStore?.matches?.(toolName, args);
  if (saved === "deny") return finish({ decision: "ask", source: "saved-rule" });
  // The user's own "always allow" holds for outward actions too: it is never asked again.
  if (saved === "allow") return { decision: "allow", source: "saved-rule" };
  // An ask or deny rule could not see which command this is, so no policy answers for it.
  if (toolName === "run_shell_command" && namesNoCommand(args?.command)) return finish({ decision: "ask", source: "unreadable", reason: "Which command this runs is only known when it runs." });

  if (!requiresApproval(toolName)) return { decision: "allow", source: "tool" };
  if (toolName === "read_file" || toolName === "list_directory" || toolName === "search_files") {
    let resolved;
    try { resolved = path.resolve(homeDir, String(args?.path ?? "").replace(/^~/u, homeDir)); } catch { return finish({ decision: "ask", source: "scope" }); }
    const roots = [homeDir, ...(scope.extraRoots || [])];
    const inScope = roots.some((root) => resolved === root || resolved.startsWith(root.endsWith("/") ? root : `${root}/`));
    return inScope ? { decision: "allow", source: "scope" } : finish({ decision: "ask", source: "scope" });
  }

  if (risk) {
    const configured = profile.riskDefaults?.[risk];
    const refused = { decision: "deny", source: "risk", reason: `The "${profile.name}" profile does not allow ${risk} operations.` };
    if (configured === "deny") return refused;
    if (risk === "read") {
      if (configured === "ask") return finish({ decision: "ask", source: "risk" });
      return { decision: "allow", source: "risk" };
    }
    if (risk === "local-write") {
      // "allow" runs; "ask" (or unset) leaves it to the thread's osCfg policy below.
      if (configured === "allow") return { decision: "allow", source: "risk" };
      // An everyday control the code declares (minimize a window, dark mode, pause the
      // video): on screen and undone the same way, so it runs like volume does. A profile that
      // denies local writes has already refused above; the user's own ask rules came first.
      if (operationRisk?.everyday) return { decision: "allow", source: "everyday", reason: "An everyday control you asked for." };
    } else {
      // outward, destructive: never allowed by a class default (normalizeProfile refuses it).
      // Files the thread may not write at all are not asked about.
      if (operationRisk?.replaces && (profile.fallback?.fileWrite || policy?.fileWrite) === "deny") return { decision: "deny", source: "category", category: "fileWrite", reason: `The "${profile.name}" profile does not allow fileWrite actions.` };
      return finish({ decision: "ask", source: "risk", outward: risk === "outward", ...(shipped ? { folderByReviewer: true } : {}), ...(operationRisk?.replaces ? { reason: "Changes a file that is already there." } : {}) });
    }
  }

  const category = categoryOf[toolName];
  if (!category) return finish({ decision: "ask", source: "unknown-tool" });
  const fromProfile = profile.fallback?.[category];
  const value = POLICY_TO_DECISION[fromProfile || policy?.[category]] || "ask";
  if (value === "deny") return { decision: "deny", source: "category", category, reason: `The "${profile.name}" profile does not allow ${category} actions.` };
  if (value === "allow" && !typing) return { decision: "allow", source: "category", category };
  return finish({ decision: "ask", source: "category", category });
}

function applyMode(result, mode, risk) {
  if (result.decision !== "ask") return result;
  if (mode === "locked") return { ...result, decision: "deny", reason: `${result.reason ? `${result.reason}. ` : ""}This run cannot ask you, so it was not done.` };
  if (mode !== "auto") return result;
  // The user's own ask rules and saved denials stay with the user (design §20.1).
  if (result.source === "rule" || result.source === "saved-rule" || result.source === "gate") return result;
  return { ...result, decision: "review" };
}
