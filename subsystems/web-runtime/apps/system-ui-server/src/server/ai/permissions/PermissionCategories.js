// Shared category list + defaults for the agent's per-category permission policy.
// One flat file both PermissionPolicyStore (global, admin) and ThreadPermissionStore
// (per-thread override) import, so the two never drift out of sync on what a category
// is called or what "not configured" means.
export const PERMISSION_CATEGORIES = ["shell", "fileWrite", "fileDelete", "osCfg", "avatarControl", "phoneCall", "triggers"];

// "approval" = requires in-chat human approval (the old, always-on behavior).
// "auto" = runs immediately, no approval prompt. avatarControl defaults to "auto" since
// nothing it does is destructive or irreversible (see AgentToolRegistry's
// NO_APPROVAL_TOOLS, which already hard-codes this at the tool level independent of
// this policy layer -- this default just keeps the two consistent for Settings display).
export const GLOBAL_POLICY_DEFAULTS = {
  shell: "approval",
  fileWrite: "approval",
  fileDelete: "approval",
  osCfg: "approval",
  avatarControl: "auto",
  phoneCall: "approval",
  // Creating a trigger means the agent will act autonomously later, unattended,
  // possibly in a brand-new thread nobody is watching -- the human should see and
  // approve what's being set up, same reasoning as phoneCall.
  triggers: "approval",
};

export function isValidPolicyValue(value) {
  return value === "approval" || value === "auto";
}
