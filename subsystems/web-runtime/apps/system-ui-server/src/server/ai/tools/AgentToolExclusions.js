// Permanent hard-exclusion list for the AI Agent's tool-calling loop (see
// AgentToolLoop.js / AgentToolRegistry.js). This is a BLOCKLIST, not an allowlist: the
// agent may propose any shell command or file path except one matching a pattern here.
// A match means the tool refuses execution outright -- it is never even surfaced to the
// human as an approvable action, and no in-chat "Approve" click can override it. This is
// intentionally the one piece of the tool-calling feature the user asked to have real
// unit tests (see tests/agent-tool-exclusions.test.js).
//
// Matching is real glob/wildcard matching (`*` = any run of characters, `?` = exactly one
// character), not substring matching -- substring matching is trivially bypassable (e.g.
// a naive `command.includes("rm -rf /")` check would miss `rm -rf /home` and would also
// wrongly flag an innocuous string that merely *contains* the substring inside a larger,
// safe token). Patterns are matched against the *whole* candidate string, anchored at
// both ends, so `rm -rf /home*` matches `rm -rf /home` and `rm -rf /home/bob` but not
// `rm -rf /home-of-fun-facts.txt` unless the pattern's own wildcard covers it.

import os from "node:os";
import path from "node:path";
import { protectedAt } from "../permissions/ProtectedPlaces.js";

/** Converts a shell-glob-style pattern (`*`, `?`) into an anchored RegExp. */
function globToRegExp(pattern) {
  let out = "^";
  for (const ch of pattern) {
    if (ch === "*") out += ".*";
    else if (ch === "?") out += ".";
    else out += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  out += "$";
  return new RegExp(out, "i");
}

/**
 * Shell-command exclusion patterns. Each pattern is checked against the full,
 * trimmed command string as given to the shell tool. Patterns use `*`/`?` wildcards.
 */
export const SHELL_EXCLUSION_PATTERNS = [
  // Destructive filesystem-root wipes.
  "rm -rf /",
  "rm -rf /*",
  "rm -fr /",
  "rm -fr /*",
  "rm -rf ~",
  "rm -rf ~/*",
  "rm -rf /home",
  "rm -rf /home*",
  "rm -rf /home/*",
  "rm -rf --no-preserve-root*",
  "rm --no-preserve-root*",
  // Filesystem creation / formatting.
  "mkfs*",
  "*mkfs.*",
  // Raw disk imaging onto a block device.
  "dd if=* of=/dev/*",
  "dd *of=/dev/*",
  // Disk-wiping utilities against real block devices.
  "shred *dev*",
  "shred*/dev/*",
  "wipefs*/dev/*",
  "wipefs *dev*",
  // Fork bombs (the classic form and common obfuscations).
  ":(){ :|:& };:",
  ":(){:|:&};:",
  "* :(){ :|:& };: *",
  // Sudoers / PAM / authentication configuration.
  "*visudo*",
  "*/etc/sudoers*",
  "* /etc/sudoers*",
  "*/etc/pam.d/*",
  "*passwd -d*",
  "*passwd -l*",
  "*chmod*4755*/usr/bin/*",
  // Piping a remote script straight into a shell -- bypasses the approval model
  // itself, since the approved "command" would just be a curl/wget invocation
  // whose real effect is unbounded and invisible at approval time.
  "curl*|*sh",
  "curl*|*bash",
  "curl*| sh",
  "curl*| bash",
  "wget*|*sh",
  "wget*|*bash",
  "wget*-O-*|*",
  "wget*-O -*|*",
  "*curl * | *",
  "*wget * | *",
];

/**
 * File-path exclusion patterns (raw block devices). Matched against the resolved,
 * absolute path given to the file tool or embedded in a shell command's arguments.
 */
export const BLOCK_DEVICE_PATTERNS = [
  "/dev/sd*",
  "/dev/nvme*",
  "/dev/vd*",
  "/dev/xvd*",
  "/dev/mmcblk*",
  "/dev/hd*",
  "/dev/loop*",
  "/dev/mapper/*",
  "/dev/disk/*",
];

/**
 * The Assistant can never change its own access -- its permission profiles, a
 * thread's profile copy or run mode, the global policy, or saved approval rules -- whatever
 * the profile or mode says. Only the user changes these, in Settings, the thread header or
 * os-cfg. Matched against the resolved path of a write/edit/delete, and against shell text.
 */
export const AGENT_SELF_PATH_PATTERNS = [
  "*/ai-agent/thread-permissions/*",
  "*/ai-agent/permission-profiles.json*",
  "*/ai-agent/approval-requests.json*",
  "*/ai-agent/persistent-approvals.json*",
  "/var/lib/appmage/ai-agent/*", // protected-place: the device folder, refused by pattern as well
];
export const AGENT_SELF_SHELL_PATTERNS = [
  "*AiAgentRpc.*",
  "*os-cfg agent profiles save*",
  "*os-cfg agent profiles duplicate*",
  "*os-cfg agent profiles remove*",
  "*os-cfg agent profiles set-default*",
  "*os-cfg agent thread set-*",
  "*thread-permissions*",
  "*permission-profiles.json*",
  "*persistent-approvals.json*",
  "*approval-requests.json*",
  "*agent-approval-*",
  "*permission-policy.json*",
];

const compiledShellPatterns = SHELL_EXCLUSION_PATTERNS.map(p => ({ pattern: p, re: globToRegExp(p) }));
const compiledBlockDevicePatterns = BLOCK_DEVICE_PATTERNS.map(p => ({ pattern: p, re: globToRegExp(p) }));
const compiledAgentSelfPaths = AGENT_SELF_PATH_PATTERNS.map(p => ({ pattern: p, re: globToRegExp(p) }));
const compiledAgentSelfShell = AGENT_SELF_SHELL_PATTERNS.map(p => ({ pattern: p, re: globToRegExp(p) }));

/**
 * Refuses a write/edit/delete of anything that steers the Assistant: its settings, permissions, memory and
 * triggers, from the registry of protected stores (permissions/ProtectedPlaces.js) and the patterns above.
 */
export function checkAgentSelfPath(filePath, homeDir = os.homedir()) {
  const file = String(filePath ?? "").trim();
  const place = path.isAbsolute(file) ? protectedAt(file, homeDir) : null;
  const result = place?.kind === "assistant-control" ? { excluded: true, pattern: place.path } : matchAny(file, compiledAgentSelfPaths);
  return result.excluded
    ? { excluded: true, pattern: result.pattern, reason: "The Assistant cannot change its own settings, permissions or memory files; only you can, in Settings or the thread header." }
    : { excluded: false, pattern: null, reason: null };
}

/** Matches `candidate` (a single string) against a list of {pattern, re} entries. */
function matchAny(candidate, compiledPatterns) {
  for (const { pattern, re } of compiledPatterns) {
    if (re.test(candidate)) return { excluded: true, pattern };
  }
  return { excluded: false, pattern: null };
}

/**
 * Checks a proposed shell command against the hard exclusion list.
 * @param {string} command - the exact, literal command string the agent proposed.
 * @returns {{excluded: boolean, reason: string|null, pattern: string|null}}
 */
export function checkShellCommand(command) {
  const normalized = String(command ?? "").trim();
  const bySelf = matchAny(normalized, compiledAgentSelfShell);
  if (bySelf.excluded) {
    return { excluded: true, pattern: bySelf.pattern, reason: "The Assistant cannot change its own permissions or call its own configuration RPCs; only you can." };
  }
  const byShellPattern = matchAny(normalized, compiledShellPatterns);
  if (byShellPattern.excluded) {
    return { excluded: true, pattern: byShellPattern.pattern, reason: `Command matches hard-excluded pattern "${byShellPattern.pattern}".` };
  }
  // Also refuse any shell command that directly names a raw block device anywhere in
  // its text (covers `cat /dev/sdb > file`, `parted /dev/nvme0n1 ...`, etc. that
  // wouldn't otherwise match a whole-string shell pattern).
  const tokens = normalized.split(/\s+/);
  for (const token of tokens) {
    const byToken = matchAny(token, compiledBlockDevicePatterns);
    if (byToken.excluded) {
      return { excluded: true, pattern: byToken.pattern, reason: `Command references a raw block device path ("${token}") matching hard-excluded pattern "${byToken.pattern}".` };
    }
  }
  return { excluded: false, pattern: null, reason: null };
}

/**
 * Checks a proposed file path (already resolved to an absolute path by the caller)
 * against the block-device exclusion list.
 * @param {string} filePath
 * @returns {{excluded: boolean, reason: string|null, pattern: string|null}}
 */
export function checkFilePath(filePath) {
  const normalized = String(filePath ?? "").trim();
  const result = matchAny(normalized, compiledBlockDevicePatterns);
  if (result.excluded) {
    return { excluded: true, pattern: result.pattern, reason: `Path matches hard-excluded block-device pattern "${result.pattern}".` };
  }
  return { excluded: false, pattern: null, reason: null };
}

// The keyring and other password stores: no tool reads them, whatever path or command names them.
const SECRET_STORE = /appmage\/keyring\b|\/keyrings?\/|\bsecret-tool\b|\bkwallet|\.runtime\/dev-login|\blogin\.keychain|\bkeepassxc-cli\b|\bpass\s+show\b/iu;

/** Whether a tool call would read or touch a password store directly (a shell, a file read). */
export function touchesSecretStore(toolName, args = {}) {
  if (/^secret_/u.test(String(toolName))) return false;
  if (toolName === "os_rpc_call" && /^Keyring(Rpc|Service)\./u.test(String(args?.method || ""))) return false;
  let text;
  try { text = JSON.stringify(args ?? {}); } catch { text = String(args); }
  return SECRET_STORE.test(text);
}

export const __internal = { globToRegExp };
