// Permission profiles: what the Assistant may do without asking, per thread.
//
// A profile is data:
//   { id, name, description, version,
//     rules: [{ kind, pattern, action, note?, match?, not_match? }],
//     riskDefaults: { read, "local-write", outward, destructive, privileged },
//     fallback: { shell, fileWrite, fileDelete, osCfg, ... } }
//
// Rule kinds and what they match:
//   command    -- each simple command of a shell line, argv joined by spaces
//   fileRead   -- absolute path a read/list/search tool touches (~ expanded)
//   fileWrite  -- absolute path a write/edit/delete tool touches
//   rpc        -- "Service.method" of os_rpc_call
//   url        -- full URL of a web/browser tool
//   app        -- "appId:commandId" of os_semantic_ui
//
// Evaluation (PermissionEngine): hard exclusions, then deny, ask, allow rules; then the
// RPC risk-class defaults; then the profile's per-category fallback, else the global
// policy. Deny always wins. An allow rule is final whatever the risk class -- except that
// privileged work still goes through polkit, which no profile can bypass.

import path from "path";
import { privilegedText, removesAccount } from "../privileged/PrivilegedCommand.js";
import { CLI_GROUPS } from "../commands/cli/groups.js";
import { classOf, cliInputsOf, commandPath, onAssistant, packCommandsOf, rpcMethodsOf } from "../commands/cli/CliGroup.js";
import { checkFilePath, touchesSecretStore } from "../tools/AgentToolExclusions.js";
import { hasHiddenControl } from "./VisibleText.js";
import { bareLine, parseCommandLine } from "./ShellLine.js";
import { climbs, commandFiles, commandFolder, movesFolder, namesClimbingPath, relativeOsCfgFile, relativeProgram, staysIn } from "./CommandFolder.js";
import { onlyLooks, onlyStatus, optionsDecide } from "./ReadingCommands.js";
import { isBuiltFromSpec } from "../commands/cli/declaredPaths.js";
import { isOsCfg, namedOsCfg, osCfgCommand, osCfgFiles, osCfgFilesLater } from "../commands/cli/osCfgCommand.js";

export { parseCommandLine };

// "secret": a keyring item by name (glob, case-insensitive) -- may the Assistant use it?
export const RULE_KINDS = Object.freeze(["command", "fileRead", "fileWrite", "rpc", "url", "app", "secret"]);
export const RULE_ACTIONS = Object.freeze(["allow", "ask", "deny"]);
export const RUN_MODES = Object.freeze(["assisted", "auto", "locked"]);

/** The run mode a conversation starts in when none was saved. The Voice conversation
 * runs in auto mode (a reviewer decides, the user is asked only when it must be), since a call
 * cannot wait on approval cards; every other conversation starts assisted. */
export function defaultRunMode(threadId) {
  return threadId === "avatar-live" ? "auto" : "assisted";
}
// Where a command or file rule applies (design §17): inside the sandbox (default), or outside
// it -- an unsandboxed command runs as the user without the sandbox's limits; an unsandboxed
// file rule lifts a path out of the sandbox's always-hidden set.
// "privileged": a command rule deciding whether the Assistant may ask to run
// that command as root through run_privileged.
export const RULE_SCOPES = Object.freeze(["sandboxed", "unsandboxed", "privileged"]);
// What a sandboxed command may reach on the network (design §14): nothing, the allow-listed
// hosts (built-in package registries plus the profile's own), or any host -- always through
// the proxy outside the sandbox, which logs every connection.
export const NETWORK_MODES = Object.freeze(["none", "allowlist", "all"]);
// How long an optional request waits in auto mode before it expires (= denied,
// recorded as "no response"), in seconds per risk class. 0 never expires. Longer for
// outward and privileged actions.
export const DEFAULT_APPROVAL_TIMEOUTS = Object.freeze({ read: 60, "local-write": 120, destructive: 300, outward: 600, privileged: 600 });
export const MAX_APPROVAL_TIMEOUT = 24 * 3600;

/** Seconds an optional request of this risk class may wait; 0 means it never expires. */
export function approvalTimeoutSeconds(profile, risk) {
  const timeouts = { ...DEFAULT_APPROVAL_TIMEOUTS, ...(profile?.approvalTimeouts || {}) };
  return timeouts[risk] ?? timeouts["local-write"];
}

export const FALLBACK_CATEGORIES = Object.freeze(["shell", "fileWrite", "fileDelete", "osCfg", "avatarControl", "phoneCall", "triggers"]);
const DECISIONS = ["allow", "ask", "deny"];
// A blanket class default can never be "allow" for these: an explicit rule must name the
// operation (design §4; outward is the reviewer's call in auto mode).
const NEVER_ALLOW_BY_DEFAULT = new Set(["outward", "destructive", "privileged"]);

const READ_COMMANDS = ["ls", "ls *", "cat *", "head", "head *", "tail", "tail *", "wc", "wc *", "df", "df *", "du *", "ps", "ps *", "free", "free *", "uname", "uname *",
  "whoami", "id", "id *", "date", "date *", "sleep *", "pwd", "which *", "command -v *", "type *", "file *", "stat *", "uptime", "lsblk", "lsblk *", "ip addr", "ip addr *", "ip route", "ip link",
  "grep *", "rg *", "find *", "tree", "tree *", "echo *", "env", "printenv", "printenv *", "hostname", "locale", "nproc", "lscpu", "lsusb", "lspci",
  "sed -n *", "git status", "git status *", "git log", "git log *", "git diff", "git diff *", "git show *", "git branch", "git branch -a"];

// Status commands that need the session bus or the system journal, which the sandbox never
// exposes: they run outside it, read-only, without asking.
const STATUS_COMMANDS_UNSANDBOXED = ["systemctl --user status *", "systemctl status *", "systemctl --user list-units*", "systemctl list-units*",
  "journalctl --user *", "journalctl -u *", "loginctl list-sessions", "loginctl show-session *"]
  .map((pattern) => ({ kind: "command", pattern, action: "allow", scope: "unsandboxed", note: "needs the session bus or journal" }));

// As administrator: the kernel log.
const KERNEL_LOG = "dmesg --level=*";
/** The patterns above, which say "this only looks": they cover a command only with the options that keep it so
 * (ReadingCommands.js), also in a copy of a profile and where a person wrote the same pattern. */
const LOOKING_PATTERNS = new Set([...READ_COMMANDS, ...STATUS_COMMANDS_UNSANDBOXED.map((rule) => rule.pattern), KERNEL_LOG].filter((pattern) => pattern.includes("*")));

/** The built-in rules outside the sandbox and as administrator. They are the only patterns that cover anything there
 * (decision for 0.3, 2026-12-17, spec §20.1); any other yes there is for this one time. */
const OUTSIDE_PATTERNS = new Set([...STATUS_COMMANDS_UNSANDBOXED.map((rule) => `unsandboxed ${rule.pattern}`), "privileged dmesg", `privileged ${KERNEL_LOG}`]);
const isOutside = (rule) => rule?.kind === "command" && ["unsandboxed", "privileged"].includes(rule.scope);
/** Whether the call runs outside the sandbox or as administrator. Typing into a running job counts: it may be a shell there. */
export const runsOutside = (toolName, args) => ["run_privileged", "shell_write_stdin"].includes(toolName) || (toolName === "run_shell_command" && args?.unsandboxed === true);
/** Whether an allow rule can cover anything: not one a person saved for commands outside the sandbox or as administrator. */
export const hasEffect = (rule) => !isOutside(rule) || rule.action !== "allow" || OUTSIDE_PATTERNS.has(`${rule.scope} ${rule.pattern}`);

// App-spec §11: deploying something the Assistant built is the person's decision, in
// every profile that allows changes -- an explicit ask goes to the person even in Auto mode.
// So do publishing it to the store and installing or updating a store app.
const DEPLOY_RULES = ["CreationRpc.deploy", "CreationRpc.rollback", "CreationRpc.installApp", "AppStoreRpc.publish", "AppStoreRpc.install", "AppStoreRpc.update"].flatMap((method) => [
  { kind: "rpc", pattern: method, action: "ask", note: "installs something built for you: you approve it" },
  { kind: "command", pattern: `os-cfg rpc call ${method}*`, action: "ask", note: "installs something built for you: you approve it" },
]);
const SUDO_RULE = { kind: "command", pattern: "sudo *", action: "deny", note: "sudo never works here: use run_privileged (the user approves it with their password)", match: ["sudo pacman -S htop"] };

// Everyday controls the user asks for directly ("record my screen", "change my wallpaper"): each
// is visible on screen and undone the same way, so they run without asking in Default and
// Developer -- through os_rpc_call or the same RPC as an os-cfg command. Not network power
// (switching Wi-Fi off would cut the Assistant off mid-task).
export const EVERYDAY_RPCS = Object.freeze([
  "SystemRpc.captureScreenshot", "SystemRpc.startScreencast", "SystemRpc.stopScreencast",
  "SystemRpc.pauseScreencast", "SystemRpc.resumeScreencast",
  "SystemRpc.setSystemControl", "SystemRpc.adjustSystemControl", "SystemRpc.setBluetoothPower", "AudioEngineRpc.setCategoryVolume",
  "WallpaperRpc.changeDesktopWallpaper", "NotificationRpc.setDndEnabled", "NotificationRpc.dismiss",
  // Focus modes: read the one on and switch it, shown in the panel and switched back
  // the same way. Editing a mode's allowed people or an app's priority still asks.
  "NotificationRpc.getFocus", "NotificationRpc.setFocusMode",
  // "Undo that": puts back a settings change, recorded and undone the same way.
  "OSConfigurationRpc.undoSettingsChange",
  // Launcher (start menu) pins, apart from the dock's.
  "LauncherRpc.setAppPinnedInLauncher",
  // Recording the user asks for (voice, screen, window or webcam; user 2026-12-04: "screen and
  // voice recording both"): a take in a Studio project, stopped the same way.
  "StudioRpc.captureStart", "StudioRpc.captureStop",
  // Opening an app or a file in its app: on screen, closed the same way.
  "DesktopAppRegistryRpc.launchApp", "DesktopAppRegistryRpc.openFile",
  // "Show me how": a caption and outline on screen; changes nothing.
  "DesktopWindowRpc.showMeHow", "DesktopWindowRpc.startWelcomeTour",
  // Placing a widget or panel applet the person had made; making one is a project
  // (CreationRpc.start/check/review), and deploying it asks.
  "UserExtensionRpc.place", "CreationRpc.start", "CreationRpc.check", "CreationRpc.review",
]);
const EVERYDAY_RULES = [...EVERYDAY_RPCS.flatMap((method) => [
  { kind: "rpc", pattern: method, action: "allow", note: "everyday control you ask for" },
  { kind: "command", pattern: `os-cfg rpc call ${method}`, action: "allow", note: "everyday control you ask for" },
  { kind: "command", pattern: `os-cfg rpc call ${method} *`, action: "allow", note: "everyday control you ask for" },
]), ...["os-cfg studio capture start *", "os-cfg studio capture stop", "os-cfg studio capture stop *", "os-cfg studio capture status*",
  "os-cfg record start", "os-cfg record start *", "os-cfg record stop", "os-cfg record stop *", "os-cfg record pause", "os-cfg record resume", "os-cfg record status*", "os-cfg wallpaper change", "os-cfg wallpaper change *"]
  .map((pattern) => ({ kind: "command", pattern, action: "allow", note: "everyday control you ask for" }))];

/** The built-in profiles. Not editable; duplicate one to change it. */
export const BUILT_IN_PROFILES = Object.freeze([
  {
    id: "default",
    name: "Default",
    description: "Reads, status and everyday controls you ask for (screen recording, wallpaper, volume) run freely; other changes on this computer ask; sending, deleting and admin work always ask.",
    builtIn: true,
    useSavedPasswords: false,
    version: 1,
    riskDefaults: { read: "allow", "local-write": "ask", outward: "ask", destructive: "ask", privileged: "ask" },
    fallback: {},
    sandbox: { network: "allowlist", hosts: [] },
    rules: [
      ...READ_COMMANDS.map((pattern) => ({ kind: "command", pattern, action: "allow" })),
      ...STATUS_COMMANDS_UNSANDBOXED,
      ...EVERYDAY_RULES,
      { kind: "command", pattern: "find * -delete*", action: "ask", note: "find can delete", match: ["find . -name x -delete"], not_match: ["find . -name x"] },
      { kind: "command", pattern: "find * -exec*", action: "ask", note: "find can run commands", match: ["find . -exec rm {} ;"] },
      { kind: "command", pattern: "find * -ok*", action: "ask" },
      { kind: "command", pattern: "git push*", action: "ask", note: "publishes", match: ["git push origin main"] },
      // Sudo never works for the Assistant (no terminal password prompt, and
      // the sandbox forbids new privileges): asking would only approve a command that fails.
      SUDO_RULE,
      ...DEPLOY_RULES,
      // A privileged-scope example (the unsandboxed ones are the status commands above). Only an
      // allow: an explicit ask would send it to the user even in Auto, where the reviewer answers.
      { kind: "command", pattern: "dmesg", action: "allow", scope: "privileged", note: "reads the kernel log as administrator, while you have the password window open", match: ["dmesg"], not_match: ["dmesg --clear"] }, { kind: "command", pattern: KERNEL_LOG, action: "allow", scope: "privileged", note: "reads the kernel log as administrator", match: ["dmesg --level=err,warn"], not_match: ["dmesg --level=err --clear"] },
      { kind: "fileWrite", pattern: "~/.ssh/**", action: "deny", note: "credentials", match: ["~/.ssh/authorized_keys"], not_match: ["~/Documents/ssh.txt"] },
      { kind: "fileWrite", pattern: "~/.gnupg/**", action: "deny", note: "credentials" },
      { kind: "fileWrite", pattern: "~/.local/share/keyrings/**", action: "deny", note: "credentials" },
      { kind: "fileWrite", pattern: "~/.config/appmage/**", action: "ask", note: "the OS and agent configuration" },
      { kind: "fileRead", pattern: "~/.ssh/id_*", action: "ask", note: "private keys", match: ["~/.ssh/id_ed25519"], not_match: ["~/.ssh/known_hosts"] },
    ],
  },
  {
    id: "read-only",
    name: "Read-only",
    description: "Looks, never changes: every change, send or delete is refused.",
    builtIn: true,
    useSavedPasswords: false,
    version: 1,
    riskDefaults: { read: "allow", "local-write": "deny", outward: "deny", destructive: "deny", privileged: "deny" },
    fallback: { shell: "ask", fileWrite: "deny", fileDelete: "deny", osCfg: "deny", phoneCall: "deny", triggers: "deny" },
    sandbox: { network: "none", hosts: [] },
    rules: [...READ_COMMANDS.map((pattern) => ({ kind: "command", pattern, action: "allow" })), ...STATUS_COMMANDS_UNSANDBOXED],
  },
  {
    id: "developer",
    name: "Developer",
    description: "Default, plus builds, tests and new files in ~/Projects run freely. Changing files that are already there asks once per task and folder.",
    builtIn: true,
    useSavedPasswords: false,
    version: 1,
    riskDefaults: { read: "allow", "local-write": "allow", outward: "ask", destructive: "ask", privileged: "ask" },
    fallback: {},
    sandbox: { network: "all", hosts: [] },
    rules: [
      ...READ_COMMANDS.map((pattern) => ({ kind: "command", pattern, action: "allow" })),
      ...STATUS_COMMANDS_UNSANDBOXED,
      ...EVERYDAY_RULES,
      ...["git add *", "git commit *", "git checkout *", "git switch *", "git stash*", "git fetch*", "git pull*", "make", "make *", "cargo build*", "cargo test*", "cargo check*",
        "npm test*", "npm run *", "npm ci", "npm install", "bun test*", "bun run *", "bun install", "just *", "pytest*", "go build*", "go test*", "mkdir *", "touch *", "cp *", "mv *"]
        .map((pattern) => ({ kind: "command", pattern, action: "allow" })),
      { kind: "command", pattern: "git push*", action: "ask", note: "publishes" },
      { kind: "command", pattern: "npm publish*", action: "ask", note: "publishes" },
      SUDO_RULE,
      ...DEPLOY_RULES,
      { kind: "fileWrite", pattern: "~/Projects/**", action: "allow", match: ["~/Projects/app/src/x.js"], not_match: ["~/Documents/x"] },
      { kind: "fileWrite", pattern: "~/.ssh/**", action: "deny", note: "credentials" },
      { kind: "fileWrite", pattern: "~/.gnupg/**", action: "deny", note: "credentials" },
      { kind: "fileWrite", pattern: "~/.local/share/keyrings/**", action: "deny", note: "credentials" },
    ],
  },
]);

/** Whether a rule came with the system, in this profile or in the one it was copied from. */
export const isShippedRule = (rule) => BUILT_IN_PROFILES.some((profile) => profile.rules.some((own) => ["kind", "pattern", "action", "scope"].every((key) => own[key] === rule[key])));

/** A conversation's copy of a built-in profile, plus the rules that built-in ships now and the
 * copy lacks (taken before an update added them, e.g. the everyday controls). The copy's own
 * rules win for the same kind/pattern/scope, so a remembered or changed rule is kept. */
export function withCurrentBuiltInRules(profile) {
  const builtIn = profile && BUILT_IN_PROFILES.find((p) => p.id === profile.sourceId);
  if (!builtIn) return profile;
  const key = (r) => `${r.kind}\u0000${r.pattern}\u0000${r.scope || ""}`;
  const have = new Set((profile.rules || []).map(key));
  const missing = builtIn.rules.filter((r) => !have.has(key(r)));
  return missing.length ? { ...profile, rules: [...(profile.rules || []), ...missing] } : profile;
}

/** A conversation's profile copy for another conversation that takes its place: a yes the person gave in it (an allow
 * rule its source profile doesn't have) ends with it. Refusals and everything else go along. `source`: that profile
 * as it is now, or null when it is gone, and then no allow rule is known to be more than such a yes. */
export function withoutOwnYeses(profile, source) {
  if (!profile) return profile;
  const key = (r) => JSON.stringify([r.kind, r.pattern, r.scope || null, r.folder || null]);
  const theirs = new Map((withCurrentBuiltInRules(source)?.rules || []).map((r) => [key(r), r]));
  return { ...profile, rules: (profile.rules || []).flatMap((rule) => {
    if (rule.action === "deny") return [rule];
    const original = theirs.get(key(rule));
    if (original) return [rule.action === "allow" ? original : rule]; // a yes that changed the profile's own rule
    return rule.action === "allow" ? [] : [rule];
  }) };
}

export const DEFAULT_PROFILE_ID = "default";

/** Validates and normalizes a profile; throws with a precise message. */
export function normalizeProfile(input) {
  if (!input || typeof input !== "object") throw new Error("A profile must be an object.");
  const name = String(input.name || "").trim();
  if (!name || name.length > 80) throw new Error("A profile needs a name of 1-80 characters.");
  const id = String(input.id || "").trim();
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/u.test(id)) throw new Error(`Profile id "${id}" must be lowercase letters, digits and dashes.`);
  const rules = (Array.isArray(input.rules) ? input.rules : []).map((rule, index) => {
    if (!RULE_KINDS.includes(rule?.kind)) throw new Error(`Rule ${index + 1}: kind must be one of ${RULE_KINDS.join(", ")}.`);
    if (!RULE_ACTIONS.includes(rule?.action)) throw new Error(`Rule ${index + 1}: action must be allow, ask or deny.`);
    const pattern = String(rule.pattern || "").trim();
    if (!pattern || pattern.length > 500) throw new Error(`Rule ${index + 1}: pattern must be 1-500 characters.`);
    const out = { kind: rule.kind, pattern, action: rule.action };
    if (rule.note) out.note = String(rule.note).slice(0, 200);
    // An exact command rule matches only that whole line, literally (a remembered
    // script or compound line); `*` in it is text, not a wildcard.
    if (rule.exact === true && rule.kind === "command") out.exact = true;
    // The folder a remembered command was approved in (CommandFolder.js): it covers it there only.
    if (typeof rule.folder === "string" && rule.folder && rule.kind === "command") out.folder = rule.folder.slice(0, 4096);
    if (rule.scope && rule.scope !== "sandboxed") {
      if (!RULE_SCOPES.includes(rule.scope)) throw new Error(`Rule ${index + 1}: scope must be ${RULE_SCOPES.join(" or ")}.`);
      if (!["command", "fileRead", "fileWrite"].includes(rule.kind)) throw new Error(`Rule ${index + 1}: only command and file rules have a scope.`);
      if (rule.scope === "privileged" && rule.kind !== "command") throw new Error(`Rule ${index + 1}: only command rules can be privileged.`);
      out.scope = rule.scope;
    }
    for (const key of ["match", "not_match"]) if (Array.isArray(rule[key]) && rule[key].length) out[key] = rule[key].map(String).slice(0, 20);
    return out;
  });
  if (rules.length > 500) throw new Error("A profile can have at most 500 rules.");
  const riskDefaults = { read: "allow", "local-write": "ask", outward: "ask", destructive: "ask", privileged: "ask", ...(input.riskDefaults || {}) };
  for (const [risk, value] of Object.entries(riskDefaults)) {
    if (!DECISIONS.includes(value)) throw new Error(`riskDefaults.${risk} must be allow, ask or deny.`);
    if (value === "allow" && NEVER_ALLOW_BY_DEFAULT.has(risk)) throw new Error(`riskDefaults.${risk} cannot be "allow"; add an allow rule for the specific operation instead.`);
  }
  const fallback = {};
  for (const [category, value] of Object.entries(input.fallback || {})) {
    if (!FALLBACK_CATEGORIES.includes(category)) throw new Error(`Unknown fallback category "${category}".`);
    if (!DECISIONS.includes(value)) throw new Error(`fallback.${category} must be allow, ask or deny.`);
    fallback[category] = value;
  }
  const failures = checkRuleExamples({ rules });
  if (failures.length) throw new Error(`Rule examples do not hold: ${failures.join("; ")}`);
  const network = input.sandbox?.network ?? "allowlist";
  if (!NETWORK_MODES.includes(network)) throw new Error(`sandbox.network must be one of ${NETWORK_MODES.join(", ")}.`);
  const hosts = (Array.isArray(input.sandbox?.hosts) ? input.sandbox.hosts : []).map((h) => String(h).trim().toLowerCase()).filter(Boolean);
  for (const host of hosts) if (!/^(\*\.)?[a-z0-9.-]+(:\d{1,5})?$/u.test(host)) throw new Error(`sandbox.hosts: "${host}" is not a host name (example.com or *.example.com).`);
  if (hosts.length > 200) throw new Error("sandbox.hosts can list at most 200 hosts.");
  const approvalTimeouts = { ...DEFAULT_APPROVAL_TIMEOUTS };
  for (const [risk, value] of Object.entries(input.approvalTimeouts || {})) {
    if (!(risk in DEFAULT_APPROVAL_TIMEOUTS)) throw new Error(`approvalTimeouts.${risk} is not a risk class.`);
    if (!Number.isInteger(value) || value < 0 || value > MAX_APPROVAL_TIMEOUT) throw new Error(`approvalTimeouts.${risk} must be whole seconds from 0 (never) to ${MAX_APPROVAL_TIMEOUT}.`);
    approvalTimeouts[risk] = value;
  }
  // Web_search / web_fetch for threads using this profile (on unless turned off).
  const web = { enabled: input.web?.enabled !== false };
  // Whether conversations using this profile may recall other conversations.
  const crossConversation = input.memory?.crossConversation ?? "inherit";
  if (!["inherit", "on", "off"].includes(crossConversation)) throw new Error("memory.crossConversation must be inherit, on or off.");
  if (input.useSavedPasswords !== undefined && typeof input.useSavedPasswords !== "boolean") {
    throw new Error("useSavedPasswords must be a boolean.");
  }
  return { id, name, useSavedPasswords: input.useSavedPasswords === true, description: String(input.description || "").slice(0, 300), version: Number(input.version) || 1, rules, riskDefaults, fallback, sandbox: { network, hosts }, approvalTimeouts, web, memory: { crossConversation } };
}

// --- Matching -------------------------------------------------------------------------

const regexCache = new Map();
/** Glob to RegExp. `**` matches anything; `*` matches anything except "/" when `pathLike`. */
export function globRegExp(glob, { pathLike = false } = {}) {
  const key = `${pathLike ? "p" : "s"}:${glob}`;
  if (regexCache.has(key)) return regexCache.get(key);
  let re = "";
  for (let i = 0; i < glob.length; i += 1) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      re += ".*"; i += 1;
      if (pathLike && glob[i + 1] === "/") { re = re.slice(0, -2) + "(?:.*/)?"; i += 1; }
    } else if (c === "*") re += pathLike ? "[^/]*" : ".*";
    else if (c === "?") re += pathLike ? "[^/]" : ".";
    else re += c.replace(/[.+^${}()|[\]\\]/gu, "\\$&");
  }
  const compiled = new RegExp(`^${re}$`, "su");
  if (regexCache.size > 2000) regexCache.clear();
  regexCache.set(key, compiled);
  return compiled;
}

export function expandHome(p, homeDir) {
  const value = String(p ?? "");
  if (value === "~") return homeDir;
  if (value.startsWith("~/")) return path.join(homeDir, value.slice(2));
  return value;
}

const absolute = (file, dir) => path.resolve(dir, expandHome(file, dir));
const pathMatches = (pattern, candidate, homeDir) => globRegExp(absolute(pattern, homeDir), { pathLike: true }).test(absolute(candidate, homeDir));

/** Whether a deny or ask rule's pattern covers the file: by the name given, or where it really is (NamedFiles.js). */
const touches = (pattern, file, homeDir, files) => pathMatches(pattern, file, homeDir)
  || Boolean(files?.at(absolute(file, homeDir)).some((real) => pathMatches(pattern, real, files.home) || pathMatches(pattern, real, homeDir)));
/** An allow rule covers it only when the name and the real place are both inside. */
const allows = (pattern, file, homeDir, files) => pathMatches(pattern, file, homeDir)
  && (files?.at(absolute(file, homeDir)) || []).every((real) => pathMatches(pattern, real, files.home) || pathMatches(pattern, real, homeDir));

function commandRuleMatches(pattern, text) {
  return globRegExp(pattern.trim().replace(/\s+/gu, " ")).test(text);
}

/** Whether a pattern that stands for looking is asked to cover an option that does more (ReadingCommands.js). */
const doesMoreThanLook = (pattern, argv) => LOOKING_PATTERNS.has(pattern.trim().replace(/\s+/gu, " ")) && !onlyLooks(argv);

// The words of a command as an allow pattern reads them: a blank inside a word is no word break, so
// "python tools/ok.py *" does not cover python 'tools/ok.py x/../../other.py'.
const wordsOf = (argv) => argv.map((word) => String(word).replace(/\s/gu, "\u0000")).join(" ");

/**
 * Whether an allow pattern covers this command. os-cfg is one program with every power, so a
 * pattern with a wildcard ("os-cfg user *") covers the commands that only read; one that changes
 * or deletes something needs a pattern that names it ("os-cfg record start *"). Only "*" alone,
 * written to allow every command, covers those too. An unrecognised one is never covered, nor a path with
 * a ".." part, nor a program of a folder (./x) where the rule does not say which folder.
 */
function allowCovers(pattern, argv, { folder = null } = {}) {
  if (!commandRuleMatches(pattern, wordsOf(argv)) || argv.some(climbs) || (relativeProgram(argv) && !folder)) return false;
  const words = pattern.trim().split(/\s+/u);
  if (doesMoreThanLook(pattern, argv)) return false;
  if (!isOsCfg(argv[0])) return true;
  const command = osCfgCommand(argv);
  if (!command) return false;
  return command.risk === "read" || words.join(" ") === "*" || isOsCfg(words[0]) && command.path.every((word, index) => words[index + 1] === word);
}

const programOf = (argv) => path.basename(String(argv[0] || ""));
// What they do is written in their arguments or in the file they are given: a * would allow any program.
const RUNS_ITS_TEXT = /^(?:(?:ba|z|da|k|fi|c|tc)?sh|python[\d.]*|pypy[\d.]*|ipython[\d.]*|node|nodejs|bun|deno|tsx|ts-node|perl[\d.]*|ruby[\d.]*|irb|php[\d.]*|lua(?:jit)?[\d.]*|[gmn]?awk|sed|ed|ex|vim?|nvim|emacs|tclsh|expect|Rscript|R|java|groovy|guile|gdb|bc|dc|m4|sqlite3?|psql|mysql|mariadb|npx|pnpx|bunx|uvx|pipx|busybox|toybox|parallel|ssh|systemd-run|dbus-run-session|script|tmux|screen)$/u;
// They run what the files of their folder say (Makefile, package.json, conftest.py).
const RUNS_THE_FOLDER = /^(?:g?make|cmake|pip[\d.]*|ninja|just|npm|pnpm|yarn|bun|deno|pytest|tox|nox|cargo|go|gradlew?|mvnw?|ant|rake|bundle|composer|ctest|meson|scons|bazel|invoke|fab|uv|poetry|dotnet|swift|mix|task|docker-compose|pre-commit)$/u;
const FOLDER_WORDS = ["test", "run", "install", "build", "task"]; // bun test, deno task
const runsTheFolder = (argv) => RUNS_THE_FOLDER.test(programOf(argv));
// Their subcommand decides: before it, an option (git -c …, systemctl -H …) leaves open which one a * would allow.
const HAS_SUBCOMMANDS = new Set(["git", "systemctl", "loginctl", "npm", "pnpm", "yarn", "cargo", "go", "bun", "deno", "uv", "docker", "podman", "flatpak", "os-cfg"]);
const ANY_PROGRAM = new Set(["exec", "x", "dlx", "eval", "create"]); // npm exec, bun x
const RUNS_A_PROGRAM = { docker: ["run", "exec", "compose"], podman: ["run", "exec"], flatpak: ["run"] };

/** Whether an approval of this command can be remembered only word for word, never with a *. */
function onlyWhole(argv) {
  const program = programOf(argv);
  if (RUNS_ITS_TEXT.test(program) && !(RUNS_THE_FOLDER.test(program) && FOLDER_WORDS.includes(argv[1]))) return true;
  if (HAS_SUBCOMMANDS.has(program)) return Boolean(argv[1]?.startsWith("-") || RUNS_THE_FOLDER.test(program) && ANY_PROGRAM.has(argv[1]) || RUNS_A_PROGRAM[program]?.includes(argv[1]) || LOOKING_PATTERNS.has(`${program} ${argv[1]} *`) && !onlyLooks(argv));
  return optionsDecide(program) && !onlyLooks(argv); // find -delete, rg --pre, journalctl --cursor-file
}

/** Whether a rule saved for a folder (or for none) holds in the folder this call runs in, and the command stays there:
 * not `make -C /tmp/other`, which runs what that folder says. */
function sameFolder(rule, toolName, args, homeDir, commands = [], files = null) {
  if (!rule.folder) return true;
  if (movesFolder(commands) || typeof args?.cwd !== "string") return false;
  const folder = absolute(rule.folder, homeDir);
  if (folder !== absolute(args.cwd || "/", homeDir)) return false;
  return !commands.some((part) => runsTheFolder(part.argv)) || staysIn(folder, toolName, args, { homeDir, files });
}
/** A built-in status rule, outside the sandbox or as administrator. */
const statusCovers = (rule, argv) => OUTSIDE_PATTERNS.has(`${rule.scope} ${rule.pattern}`) && allowCovers(rule.pattern, argv) && onlyStatus(argv);
/** An exact saved line: the same text, in the same folder where that matters, and no path with a ".." part. */
function exactCovers(rule, line, toolName, args, homeDir) {
  if (!rule.exact || rule.pattern !== line || namesClimbingPath(toolName, args)) return false;
  return rule.folder ? sameFolder(rule, toolName, args, homeDir) : !commandFolder(toolName, args).needed;
}

// Another program of that name (./os-cfg), variables set for it (BUN_OPTIONS=... loads code into it)
// and a command os-cfg does not have.
const unrecognised = (commands) => commands.some((part) => namedOsCfg(part.argv[0]) && (part.setsVariables || !isOsCfg(part.argv[0]) || !osCfgCommand(part)));

// bash builtins that can change what a later word of the line runs, and plain assignments.
const CHANGES_SHELL = /^(?:\.|alias|bind|builtin|declare|enable|eval|exec|export|getopts|hash|let|local|mapfile|printf|read|readarray|readonly|set|shopt|source|trap|typeset|unalias|unset|[A-Za-z_]\w*\+?=.*)$/su;
/** os-cfg on one line with such a word: no rule with a wildcard covers it. */
const redirectable = (commands) => commands.some((part) => isOsCfg(part.argv[0])) && commands.some((part) => CHANGES_SHELL.test(part.argv[0]));

/** Whether a command or root script holds an os-cfg call that is not recognised (osCfgCommand): no
 * rule covers it, an exact one included, and the person is asked every time. */
export function unrecognisedOsCfg(toolName, args = {}) {
  if (toolName === "run_privileged" && !args.script) return Array.isArray(args.argv) && unrecognised([{ argv: args.argv }]);
  return ["run_shell_command", "run_privileged"].includes(toolName) && unrecognised(targetsOf(toolName, args).commands);
}

/** A command or root script with a control character in it: nothing but the person's answer covers it. */
export function hidesControl(toolName, args = {}) {
  if (toolName === "run_shell_command") return hasHiddenControl(args.command);
  if (toolName !== "run_privileged") return false;
  return args.script ? hasHiddenControl(String(args.script).replace(/\r\n?/gu, "\n")) : Array.isArray(args.argv) && args.argv.some(hasHiddenControl);
}

/**
 * The target(s) a tool call touches, per rule kind. `commands` for shell lines carries the
 * parsed simple commands.
 */
export function targetsOf(toolName, args = {}) {
  switch (toolName) {
    case "run_shell_command": {
      const { commands, parsed } = parseCommandLine(args.command);
      return { kind: "command", line: String(args.command ?? ""), commands, parsed };
    }
    case "run_privileged": {
      // An argv as one line, or the whole script (remembered only exactly, never by pattern).
      const line = privilegedText(args);
      const { commands, parsed } = parseCommandLine(line);
      return { kind: "command", line, commands, parsed };
    }
    case "read_file": case "list_directory": case "search_files":
      return { kind: "fileRead", paths: [args.path].filter((p) => p != null) };
    case "write_file": case "edit_file": case "delete_file": case "grant_file_scope":
      return { kind: "fileWrite", paths: [args.path].filter((p) => p != null) };
    case "os_rpc_call":
      return { kind: "rpc", value: String(args.method ?? "") };
    case "request_sandbox_access": {
      // Design §20.2: decided like the access it grants.
      const target = String(args.target ?? "");
      if (args.kind === "host") return { kind: "url", value: `https://${target.toLowerCase()}/` };
      // A folder grant is checked as writing inside it ("~/.ssh/**" denies "~/.ssh").
      const inside = `${target.replace(/\/+$/u, "")}/…`;
      return args.kind === "read" ? { kind: "fileRead", paths: [target, inside] } : { kind: "fileWrite", paths: [inside] };
    }
    case "secret_type":
      return { kind: "secret", value: String(args.name ?? "").trim().toLowerCase() };
    case "os_semantic_ui":
      return { kind: "app", value: `${args.target?.appId || args.target?.surface || "*"}:${(args.id === "app.state.read" && args.value?.id) || (args.id ?? "")}` };
    default:
      if (typeof args.url === "string") return { kind: "url", value: args.url };
      return null;
  }
}

/**
 * The profile rule an approval's "Remember" would add, with an editable pattern:
 * a command's program and subcommand (`git commit *`), the exact text of a script, a compound
 * line or an os-cfg command (so a changed one asks again), a file's folder, a URL's site, the
 * exact RPC method or app command. Null when the tool has no rule kind (the legacy store is
 * used), and for what is asked every time: a command outside the sandbox or as administrator, removing an account,
 * an unrecognised os-cfg command.
 */
export function rememberRuleFor(toolName, args = {}) {
  if (removesAccount(toolName, args) || unrecognisedOsCfg(toolName, args) || hidesControl(toolName, args)) return null;
  const target = targetsOf(toolName, args);
  if (!target) return null;
  if (runsOutside(toolName, args) || namesClimbingPath(toolName, args)) return null; // no rule would cover it
  if (target.kind === "command") {
    const line = bareLine(target.line);
    if (line !== line.trim()) return null; // a stored rule loses other blanks at its ends
    // A pattern could not cover any other line: it is remembered as it is.
    const simple = target.commands.length === 1 && target.commands[0].allowable && !onlyWhole(target.commands[0].argv);
    const { needed, folder } = commandFolder(toolName, args);
    if (!simple || isOsCfg(target.commands[0].argv[0])) return needed && !folder ? null : { kind: "command", pattern: line, exact: true, ...(needed ? { folder } : {}) };
    const words = target.commands[0].text.split(" ");
    const { argv } = target.commands[0];
    const sub = /^[a-z][\w.-]*$/iu.test(words[1] || "") ? ` ${words[1]}` : ""; // a subcommand narrows the rule
    // A program or script of a folder (./install.sh, bash install.sh) is that one only in its folder.
    // So is one remembered without a *, and one that runs what its folder says: `make` runs that folder's Makefile.
    const local = relativeProgram(argv) || runsTheFolder(argv) || sub.includes(".") || words.length === (sub ? 2 : 1);
    if (local && !folder) return null;
    return { kind: "command", pattern: `${words[0]}${sub}${words.length > (sub ? 2 : 1) ? " *" : ""}`, ...(local ? { folder } : {}) };
  }
  if (toolName === "request_sandbox_access") {
    const t = String(args.target || "").replace(/\/+$/u, "");
    if (args.kind === "host") return { kind: "url", pattern: `https://${t.toLowerCase()}/*` };
    return args.kind === "read" ? { kind: "fileRead", pattern: t, scope: "unsandboxed" } : { kind: "fileWrite", pattern: `${t}/**` };
  }
  if (target.kind === "fileRead" || target.kind === "fileWrite") {
    const file = String(target.paths[0] || "");
    if (!file) return null;
    const dir = file.includes("/") ? file.slice(0, file.lastIndexOf("/")) || "/" : ".";
    return { kind: target.kind, pattern: `${dir.replace(/\/$/u, "")}/**` };
  }
  if (target.kind === "url") {
    try { return { kind: "url", pattern: `${new URL(target.value).origin}/*` }; } catch { return { kind: "url", pattern: target.value }; }
  }
  return { kind: target.kind, pattern: target.value };
}

// What "Allow for 15 minutes" may cover, lowest first: changes on this computer. What leaves it
// (outward: a message, a call, sharing, publishing), deletes or needs the administrator asks each time.
const ALLOWANCE_RISKS = ["read", "local-write"];
const REMOVING = /^(?:delete|erase|remove|clear|purge|wipe|reset|uninstall|revoke|release|discard|trash|empty|unlink)/iu;
let allowanceIndex = null;

/** { group, risk } of a command whose spec opts in to its group's 15-minute allowance, else null. */
function allowanceOf(group, name, spec) {
  const effect = typeof spec.effect === "string" ? spec.effect : spec.effect?.effect;
  const choice = spec.allowance || (spec.risk === "read" ? group.readAllowance : null);
  const open = choice?.covered === true && ALLOWANCE_RISKS.includes(spec.risk) && !["destructive", "outward"].includes(effect)
    && onAssistant(spec) && !name.split(/[\s-]/u).some((word) => REMOVING.test(word));
  const files = (packCommandsOf(group)[name]?.inputs || cliInputsOf(spec)).some((input) => input.path && input.path !== "none");
  return open ? { group: group.namespace, risk: spec.risk, ...(files ? { files } : {}) } : null;
}

/** The covered commands by command path and by RPC method (the os tool runs the same command as its RPC). */
function allowanceCommands() {
  if (allowanceIndex) return allowanceIndex;
  allowanceIndex = { paths: new Map(), methods: new Map() };
  for (const group of CLI_GROUPS) {
    for (const [name, spec] of Object.entries(group.commands)) {
      const entry = allowanceOf(group, name, spec);
      allowanceIndex.paths.set(commandPath(group, name), entry);
      // A method two commands share is as closed as the stricter of them.
      for (const rpc of rpcMethodsOf(spec)) {
        const method = `${classOf(group, spec)}.${rpc}`;
        const known = allowanceIndex.methods.get(method);
        allowanceIndex.methods.set(method, !entry || known === null ? null
          : { ...(known?.risk === "local-write" ? known : entry), files: Boolean(entry.files || known?.files) });
      }
    }
  }
  return allowanceIndex;
}

/** The os-cfg commands a call runs ([null] for one no allowance may cover), or null when it runs none. */
function allowanceTargets(toolName, args) {
  if (toolName === "os_rpc_call") {
    const { methods } = allowanceCommands();
    const command = methods.get(args?.method);
    // A command that takes files is covered as the os tool's own call, whose paths come from its spec.
    if (!command || (command.files && !isBuiltFromSpec(args.params))) return [null];
    const params = args.params && typeof args.params === "object" ? args.params : {};
    const removes = Object.entries(params).some(([key, value]) => value && key.split(/(?=[A-Z])|[-_]/u).some((word) => REMOVING.test(word)));
    return [removes ? null : command];
  }
  if (toolName !== "run_shell_command" && toolName !== "run_privileged") return null;
  const { commands, parsed } = targetsOf(toolName, args);
  if (!commands.some((part) => namedOsCfg(part.argv[0]))) return null;
  if (!parsed || unrecognised(commands) || toolName === "run_privileged") return [null];
  return commands.map((part) => {
    if (!part.allowable || !isOsCfg(part.argv[0])) return null;
    const removes = part.argv.some((word) => word.startsWith("--") && word.slice(2).split("-").some((piece) => REMOVING.test(piece)));
    const command = osCfgCommand(part);
    const files = Object.values(osCfgFiles(part)).flat();
    if (osCfgFilesLater(part) || files.some((file) => checkFilePath(file).excluded || touchesSecretStore("read_file", { path: file }))) return null;
    return removes || !command ? null : allowanceCommands().paths.get(command.path.join(" ")) || null;
  });
}

/** Never answered by an allowance, whatever tool it goes through: it leaves this computer, or deletes. */
export const asksEachTime = (toolName, risk) => risk === "outward" || risk === "destructive" || toolName === "delete_file";

/**
 * What "Allow for 15 minutes" allows. The person wants to work without being asked: an os-cfg
 * command (typed, or through the os tool) covers its group's commands of the same or a lower risk,
 * when both specs opt in (CliGroup.js, allowance). Null when it starts no allowance: an OS command that
 * does not opt in, and anything that leaves this computer or deletes. Any other action: what Remember
 * would save.
 */
export function timedRuleFor(toolName, args = {}, risk = null) {
  if (removesAccount(toolName, args) || asksEachTime(toolName, risk) || hidesControl(toolName, args)) return null;
  const targets = allowanceTargets(toolName, args);
  if (!targets) return rememberRuleFor(toolName, args);
  if (targets.some((target) => !target) || new Set(targets.map((target) => target.group)).size !== 1) return null;
  const upTo = ALLOWANCE_RISKS[Math.max(...targets.map((target) => ALLOWANCE_RISKS.indexOf(target.risk)))];
  return { kind: "command", pattern: `os-cfg ${targets[0].group} *`, group: targets[0].group, upTo,
    ...(toolName === "run_shell_command" && args.unsandboxed ? { scope: "unsandboxed" } : {}) };
}

/** Whether a group allowance (timedRuleFor) covers this call: every os-cfg command in it, and only files
 * whose real place was looked up (`files`, NamedFiles.js). */
export function timedGroupCovers(rule, toolName, args = {}, { homeDir = "/", files = null } = {}) {
  if (namesClimbingPath(toolName, args) || filesNamed(toolName, args, { homeDir }).some((file) => !files?.open(file))) return false;
  // A file named relative to a folder nobody gave: which file it is is not known.
  if (toolName === "run_shell_command" && !args.cwd && targetsOf(toolName, args).commands.some((part) => isOsCfg(part.argv[0]) && relativeOsCfgFile(part))) return false;
  const targets = rule.group && !removesAccount(toolName, args) ? allowanceTargets(toolName, args) : null;
  return Boolean(targets?.length) && targets.every((target) => target?.group === rule.group
    && ALLOWANCE_RISKS.indexOf(target.risk) <= ALLOWANCE_RISKS.indexOf(rule.upTo));
}

const cwdsOf = (args, homeDir) => [homeDir, ...(typeof args?.cwd === "string" && args.cwd ? [absolute(args.cwd, homeDir)] : [])];
const osCfgFilesOf = (commands, args, homeDir) => commands.filter((part) => namedOsCfg(part.argv[0])).map((part) => osCfgFiles(part, { home: homeDir, cwds: cwdsOf(args, homeDir) }));
const RPC_TOOLS = ["os_rpc_call", "actions"];
const declaredFiles = (toolName, args) => (RPC_TOOLS.includes(toolName) && args?.paths && typeof args.paths === "object" && !Array.isArray(args.paths)
  ? { read: [args.paths.read].flat().filter(Boolean).map(String), write: [args.paths.write].flat().filter(Boolean).map(String) } : { read: [], write: [] });
/** Every text in an RPC call's parameters that reads like a path (/x, ~/x, ./x, file:///x). */
function pathTexts(value, out = []) {
  if (typeof value === "string") {
    const text = value.startsWith("file://") ? decodePath(value.slice(7)) : value;
    if (/^(?:\/|~(?:\/|$)|\.{1,2}(?:\/|$))/u.test(text) && text.length <= 4096 && !/\n/u.test(text)) out.push(text);
  } else if (value && typeof value === "object") for (const item of Object.values(value)) pathTexts(item, out);
  return out;
}
function decodePath(text) { try { return decodeURIComponent(text); } catch { return text; } }

/** The absolute paths a call names, as matchRules reads them: what NamedFiles.js looks up before the check. */
export function filesNamed(toolName, args = {}, { homeDir = "/" } = {}) {
  const target = targetsOf(toolName, args);
  const names = [...Object.values(declaredFiles(toolName, args)).flat(), ...(RPC_TOOLS.includes(toolName) ? pathTexts(args?.params) : []), ...(target?.paths || [])];
  if (target?.kind === "command") {
    names.push(...osCfgFilesOf(target.commands, args, homeDir).flatMap((of) => [...of.read, ...of.write]));
    names.push(...commandFiles(toolName, args, homeDir).files);
  }
  return [...new Set(names.map((name) => absolute(name, homeDir)))];
}

/**
 * The first rule of the profile that decides this call, in order deny > ask > allow.
 * Returns { action, rule, why? } or null when no rule decides. `files`: where the files it names
 * really are (NamedFiles.js), held to the same rules.
 */
export function matchRules(profile, toolName, args, { homeDir = "/", files = null } = {}) {
  // An RPC call that reads or writes declared files (an os command's paths, cli/index.js) is
  // decided by the profile's file rules for those files first: a deny refuses it, an ask asks every
  // time (no up-front approval covers a protected file), as read_file / write_file would.
  const declared = declaredFiles(toolName, args);
  for (const [kind, list] of [["fileRead", declared.read], ["fileWrite", declared.write]]) {
    for (const action of ["deny", "ask"]) {
      const rule = (profile?.rules || []).find((r) => r.kind === kind && r.action === action && list.some((p) => touches(r.pattern, p, homeDir, files)));
      if (rule) return { action, rule, everyTime: action === "ask", why: `touches a protected file` };
    }
  }
  // A path anywhere else in the parameters: whether it is read or written is not known, so it is asked.
  if (RPC_TOOLS.includes(toolName)) {
    const others = pathTexts(args?.params).filter((p) => !declared.read.includes(p) && !declared.write.includes(p));
    const rule = others.length && (profile?.rules || []).find((r) => ["fileRead", "fileWrite"].includes(r.kind) && r.action !== "allow" && others.some((p) => touches(r.pattern, p, homeDir, files)));
    if (rule) return { action: "ask", rule, everyTime: true, why: "touches a protected file" };
  }
  const target = targetsOf(toolName, args);
  if (!target) return null;
  // The files an os-cfg line declares, as the os tool's own call of the same command (above).
  if (target.kind === "command") {
    const named = osCfgFilesOf(target.commands, args, homeDir);
    for (const action of ["deny", "ask"]) {
      for (const rule of profile?.rules || []) {
        if (rule.action !== action || !["fileRead", "fileWrite"].includes(rule.kind)) continue;
        if (named.some((of) => of[rule.kind === "fileRead" ? "read" : "write"].some((file) => touches(rule.pattern, file, homeDir, files)))) return { action, rule, everyTime: action === "ask", why: "touches a protected file" };
      }
    }
  }
  // A privileged rule speaks only for run_privileged (allowing "pacman *" as root must not
  // allow it in the sandbox); a deny rule of any scope still applies to run_privileged.
  const rules = (profile?.rules || []).filter((rule) => rule.kind === target.kind && hasEffect(rule)
    && (rule.scope !== "privileged" || toolName === "run_privileged")
    && (toolName !== "run_privileged" || rule.scope === "privileged" || rule.action === "deny"));
  if (!rules.length) return null;
  const by = (action) => rules.filter((rule) => rule.action === action);

  if (target.kind === "command") {
    const parts = target.commands;
    const hit = (rule, part) => (rule.exact ? rule.pattern === bareLine(target.line)
      : commandRuleMatches(rule.pattern, part.text) || commandRuleMatches(rule.pattern, target.line.trim()));
    for (const action of ["deny", "ask"]) {
      for (const rule of by(action)) if (parts.some((part) => hit(rule, part))) return { action, rule };
    }
    // A path argument the profile protects (cat ~/.ssh/id_rsa) is not covered by an
    // allow rule for the command; the file rule's deny/ask applies, as at most "ask".
    const fileRules = (profile?.rules || []).filter((r) => (r.kind === "fileRead" || r.kind === "fileWrite") && r.action !== "allow");
    const named = commandFiles(toolName, args, homeDir);
    for (const file of named.files) {
      const rule = fileRules.find((r) => touches(r.pattern, file, homeDir, files));
      if (rule) return { action: "ask", rule, why: `touches ${file.startsWith(`${homeDir}/`) ? `~${file.slice(homeDir.length)}` : file}` };
    }
    if (named.tooMany && fileRules.length) return null; // more names than were looked at
    if (unrecognised(parts) || hasHiddenControl(target.line) || namesClimbingPath(toolName, args)) return null;
    // A remembered exact line (the user approved this whole text before) is allowed as is.
    const exact = by("allow").find((r) => exactCovers(r, bareLine(target.line), toolName, args, homeDir));
    if (exact) return { action: "allow", rule: exact };
    // Every simple command must be allowed, and each must be one an allow rule may cover.
    if (!parts.length || !target.parsed || redirectable(parts)) return null;
    const covering = [];
    for (const part of parts) {
      if (!part.allowable) return null;
      const rule = by("allow").find((r) => !r.exact && sameFolder(r, toolName, args, homeDir, parts, files) && allowCovers(r.pattern, part.argv, r));
      if (!rule) return null;
      covering.push(rule);
    }
    return { action: "allow", rule: covering[0], rules: covering };
  }

  if (target.kind === "fileRead" || target.kind === "fileWrite") {
    if (!target.paths.length) return null;
    for (const action of ["deny", "ask"]) {
      for (const rule of by(action)) if (target.paths.some((p) => touches(rule.pattern, p, homeDir, files))) return { action, rule };
    }
    if (namesClimbingPath(toolName, args)) return null;
    const rule = by("allow").find((r) => target.paths.every((p) => allows(r.pattern, p, homeDir, files)));
    return rule ? { action: "allow", rule } : null;
  }

  for (const action of ["deny", "ask", "allow"]) {
    if (action === "allow" && target.kind === "rpc" && namesClimbingPath(toolName, args)) return null;
    const rule = by(action).find((r) => globRegExp(target.kind === "secret" ? r.pattern.toLowerCase() : r.pattern).test(target.value));
    if (rule) return { action, rule };
  }
  return null;
}

/** Runs each rule's own match / not_match examples. Returns failure descriptions. */
/**
 * The unsandboxed allow rules covering every simple command of `line`, or null: the exact rule for this
 * line, or built-in status rules (no deny or ask rule matches -- callers check matchRules first).
 */
/** The privileged-scope command rule deciding this argv: deny > ask > allow, or null. */
/**
 * The privileged rule for a run_privileged request ({argv} or {script}; a bare argv array is
 * accepted too). Only the built-in kernel log rules allow one; a deny or ask pattern applies to any
 * line of a script.
 */
export function privilegedRuleFor(profile, request) {
  const args = Array.isArray(request) ? { argv: request } : (request || {});
  const line = bareLine(privilegedText(args));
  const lines = args.script ? line.split("\n").map((l) => l.trim()).filter(Boolean) : null;
  const rules = (profile?.rules || []).filter((r) => r.kind === "command" && r.scope === "privileged");
  const unknown = unrecognisedOsCfg("run_privileged", args) || hidesControl("run_privileged", args);
  const matches = (r) => {
    if (unknown && r.action === "allow") return false;
    if (r.action === "allow") return !r.exact && !lines && !climbs(args.cwd) && statusCovers(r, (args.argv || []).map(String));
    if (r.exact) return r.pattern === line;
    return lines ? lines.some((l) => commandRuleMatches(r.pattern, l)) : commandRuleMatches(r.pattern, line);
  };
  for (const action of ["deny", "ask", "allow"]) {
    const rule = rules.find((r) => r.action === action && matches(r));
    if (rule) return { action, rule };
  }
  return null;
}

/** Whether an allow pattern saved outside a profile covers the whole line: every command of it, by itself. */
export function patternCovers(pattern, line) {
  const { commands } = parseCommandLine(line);
  return commands.length > 0 && !redirectable(commands) && commands.every((part) => part.allowable && allowCovers(pattern, part.argv));
}

/** A line whose command is not known before it runs: an open quote, or a name the shell fills in. */
export const namesNoCommand = (line) => {
  const { commands, parsed } = parseCommandLine(line);
  return !parsed || commands.some((part) => part.later?.[0] === 0 || /[$`*?]/u.test(part.argv[0] || ""));
};

/** The built-in status rules that let a whole line run outside the sandbox, or null. */
export function unsandboxedRulesFor(profile, line, { cwd = null } = {}) {
  if (namesClimbingPath("run_shell_command", { command: line, cwd })) return null;
  const parsed = parseCommandLine(String(line || ""));
  if (!parsed.parsed || !parsed.commands.length || unrecognised(parsed.commands) || hasHiddenControl(line)) return null;
  const rules = (profile?.rules || []).filter((r) => r.kind === "command" && r.action === "allow" && r.scope === "unsandboxed");
  const covering = parsed.commands.map((part) => (part.allowable ? rules.find((r) => !r.exact && statusCovers(r, part.argv)) : null));
  return covering.every(Boolean) ? covering : null;
}

export function checkRuleExamples(profile, { homeDir = "/home/example" } = {}) {
  const failures = [];
  for (const rule of profile.rules || []) {
    const test = (example) => {
      if (rule.kind === "command") return parseCommandLine(example).commands.some((part) => commandRuleMatches(rule.pattern, part.text) && !(rule.action === "allow" && doesMoreThanLook(rule.pattern, part.argv)));
      if (rule.kind === "fileRead" || rule.kind === "fileWrite") return pathMatches(rule.pattern, example, homeDir);
      return globRegExp(rule.pattern).test(example);
    };
    for (const example of rule.match || []) if (!test(example)) failures.push(`"${rule.pattern}" should match "${example}"`);
    for (const example of rule.not_match || []) if (test(example)) failures.push(`"${rule.pattern}" should not match "${example}"`);
  }
  return failures;
}
