// Design §20.3: what the model knows about its permissions, without breaking the
// prompt cache. The harness guide is fixed text in the system prompt (identical for every
// conversation). The current state travels as a permission note: stored with the conversation
// at its start and whenever the profile, its copy or the run mode changes, so earlier turns
// stay byte-identical. Each note is the complete state and replaces the earlier ones.

import { hasEffect } from "./PermissionProfiles.js";

export const PERMISSION_NOTE_PREFIX = "[Permissions now";

// The guide explains each mode; the note only names it.
const MODE_TEXT = {
  locked: "Locked (no asking: what is not allowed is refused)",
  assisted: "Assisted (the user answers open cases)",
  auto: "Auto (the reviewer answers open cases)",
};

const list = (items, max) => {
  const unique = [...new Set(items)];
  if (!unique.length) return "none";
  return unique.length > max ? `${unique.slice(0, max).join(", ")} (+${unique.length - max} more)` : unique.join(", ");
};

/** The complete permission state as one short note (≤ ~150 tokens). */
export function permissionNote(policy) {
  const profile = policy?.profile || {};
  const rules = Array.isArray(profile.rules) ? profile.rules : [];
  const mode = policy?.autoFallback && policy?.mode === "auto"
    ? "Auto, paused after blocked actions (the user answers open cases)"
    : (MODE_TEXT[policy?.mode] || MODE_TEXT.assisted);
  const writable = ["~/Assistant", ...rules.filter((r) => r.kind === "fileWrite" && r.action === "allow").map((r) => r.pattern)];
  const network = profile.sandbox?.network || "allowlist";
  const hosts = profile.sandbox?.hosts || [];
  const netText = network === "none" ? "none" : network === "all" ? "any host" : `package registries${hosts.length ? ` + ${list(hosts, 4)}` : ""}`;
  const outside = rules.filter((r) => r.kind === "command" && r.action === "allow" && r.scope === "unsandboxed" && hasEffect(r)).map((r) => r.pattern);
  const root = rules.filter((r) => r.kind === "command" && r.action === "allow" && r.scope === "privileged" && hasEffect(r)).map((r) => r.pattern);
  // The kind matters: a write deny on ~/.ssh does not refuse reading it.
  const KIND = { fileWrite: "write", fileRead: "read", command: "run", url: "url", rpc: "rpc", app: "app" };
  const denied = rules.filter((r) => r.action === "deny").map((r) => `${KIND[r.kind] || r.kind} ${r.pattern}`);
  const defaults = profile.riskDefaults || {};
  const defaultText = ["local-write", "outward", "destructive", "privileged"].map((risk) => `${risk} ${defaults[risk] || "ask"}`).join(", ");
  return `${PERMISSION_NOTE_PREFIX}, replacing earlier notes: profile "${profile.name || profile.id || "Default"}"${profile.sourceId ? " (this conversation's copy)" : ""}; mode ${mode}. `
    + `Writable: ${list(writable, 4)}. Network: ${netText}. Unsandboxed without asking: ${list(outside, 2)}. `
    + `Root allowed: ${list(root, 3)} (password needed). Defaults: ${defaultText}. Denied: ${list(denied, 3)}. More: permissions_status.]`;
}

/** The latest note a conversation already carries (on a user message, or a mid-turn note). */
export function lastPermissionNote(history = []) {
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const message = history[i];
    if (message?.harnessNote) return String(message.content || "");
    if (message?.role === "user" && message.permissionNote) return String(message.permissionNote);
  }
  return null;
}

/** Fixed harness guide (system prompt; never varies, so it stays cached). */
export const PERMISSIONS_GUIDE = `### How your permissions work
Every action you take is checked in this order: a deny rule in the conversation's permission profile refuses it (always); a rule the user wrote as "ask" goes to the user; an allow rule runs it; otherwise the profile's default for that kind of operation (read, local-write, outward, destructive, privileged) leaves it open, and the run mode decides: Locked refuses, Assisted asks the user on an approval card, Auto asks a reviewer model that judges it against what the user asked (unsure cases go to the user on a timed card; in Auto every card expires and no answer means denied). Some things are never allowed whatever the profile: raw disks, /boot, polkit, sudoers/PAM, and your own settings, permissions and privilege chain.
Commands run in a sandbox: home is read-only except ~/Assistant and the folders the profile lets you write; passwords, keys and browser profiles are hidden; the network is what the profile allows. When a result carries sandboxBlocked, request exactly the escalation it names (request_sandbox_access for one folder, hidden path or host; unsandboxed: true for the session bus, display or devices; run_privileged for system files), never broader access.
Root: run_privileged runs one exact command, or one script for several root steps, as root in your terminal (a job like run_shell_command); administrator operations (users, disks, firewall) need administrator rights. Both need the user's password, which opens a 5-minute window like sudo; you never see or type it. When something is already allowed, the user is only asked for the password, never twice.
Secrets: never ask the user to paste a password or token into the chat. Use the keyring by name: secret_list, secret_env on run_shell_command, secret_type for a prompt, secret_generate for a new password. You never see values (output shows ••••); the first use of a secret in a conversation asks the user.
Plan approvals up front, especially in Auto: before a task with several steps, use check_permission on the steps you foresee (it also lists the folders and hosts a command will need from the sandbox, sandboxNeeds) and put every one that is not plainly allowed into a single request_permissions call (exact calls, a lifetime that matches what the user asked), so the user answers at most once and the task then runs without stopping; then call each action exactly as listed. The user can also approve one action, allow the same kind for 15 minutes, or remember a rule. Outside the sandbox and as root a yes is for that one time: each such command is decided when it runs, also one listed up front. Only the user changes the profile or the mode; you cannot.
Your current permissions arrive as a note starting "[Permissions now"; the latest note is the truth and replaces earlier ones, and a new one arrives when the user changes them, even mid-task. Use permissions_status for the full rules and check_permission to test a planned call before trying it. When something is refused, read the reason and the fix it names: do not retry the same action or work around a refusal; tell the user what would allow it.`;

/** What would allow a refused action, for the tool result (design §20.3, point 4). */
export function refusalFix(permission, mode) {
  if (permission?.decision === "block") return "The reviewer judged this outside what the user asked. Do what was asked, or ask the user directly; do not retry it.";
  // The rule's note says what to do instead when it has one ("sudo *" -> run_privileged).
  if (permission?.source === "rule") return `A deny rule in the profile (${permission.rule?.kind || "rule"} "${permission.rule?.pattern || ""}") refuses it${permission.rule?.note ? `: ${permission.rule.note}` : ""}. Only the user can change the profile; do not work around it.`;
  if (mode === "locked") return "This conversation is Locked: only what the profile allows runs. Tell the user; they can switch it to Assisted or Auto.";
  if (permission?.source === "risk" || permission?.source === "category") return "The profile refuses this kind of operation. Tell the user; they can choose another profile or add an allow rule.";
  return "Tell the user what you need and why; they decide.";
}
