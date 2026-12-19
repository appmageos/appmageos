// What a sub-agent may do (design §9): always a subset of its parent thread.
//
// A sub-agent's permission profile is the parent's profile with narrowing applied on top;
// nothing in a narrowing can widen it:
//   deny / ask   -- extra rules ({ kind, pattern }); deny and ask rules beat allow rules in
//                   matchRules, so adding them can only take permissions away;
//   readOnly     -- every non-read risk class denies by default and only fileRead allow
//                   rules are kept;
//   network      -- only a narrower sandbox network mode (none < allowlist < all);
//   hosts        -- only hosts the parent already allows.
// Run mode: the sub-agent runs in the parent's mode or a stricter one
// (locked > assisted > auto); it can never move to auto unless the parent is in auto.
// Tool scope: an optional allowlist of tool names, intersected with what the parent may use.
import { normalizeProfile, RULE_KINDS, NETWORK_MODES } from "../permissions/PermissionProfiles.js";

const DECISION_ORDER = { allow: 0, ask: 1, deny: 2 };
const MODE_ORDER = { auto: 0, assisted: 1, locked: 2 };
const NETWORK_ORDER = { all: 2, allowlist: 1, none: 0 };
const NON_READ_RISKS = ["local-write", "outward", "destructive", "privileged"];

/** Validates a narrowing from the parent agent; throws with a message it can act on. */
export function normalizeNarrowing(input = {}) {
  if (input === null || input === undefined) return {};
  if (typeof input !== "object") throw new Error("narrow must be an object.");
  const out = {};
  for (const action of ["deny", "ask"]) {
    if (!input[action]) continue;
    if (!Array.isArray(input[action]) || input[action].length > 50) throw new Error(`narrow.${action} must be a list of at most 50 { kind, pattern } rules.`);
    out[action] = input[action].map((rule, i) => {
      if (!RULE_KINDS.includes(rule?.kind)) throw new Error(`narrow.${action}[${i}].kind must be one of ${RULE_KINDS.join(", ")}.`);
      const pattern = String(rule.pattern || "").trim();
      if (!pattern || pattern.length > 500) throw new Error(`narrow.${action}[${i}].pattern must be 1-500 characters.`);
      return { kind: rule.kind, pattern };
    });
  }
  if (input.readOnly) out.readOnly = true;
  if (input.network !== undefined) {
    if (!NETWORK_MODES.includes(input.network)) throw new Error(`narrow.network must be one of ${NETWORK_MODES.join(", ")}.`);
    out.network = input.network;
  }
  if (input.hosts !== undefined) {
    if (!Array.isArray(input.hosts)) throw new Error("narrow.hosts must be a list of host names.");
    out.hosts = input.hosts.map((h) => String(h).trim().toLowerCase()).filter(Boolean).slice(0, 200);
  }
  return out;
}

/** The parent's profile with `narrowing` applied. Never wider than `parent`. */
export function narrowProfile(parent, narrowing = {}) {
  const base = normalizeProfile(parent);
  const n = normalizeNarrowing(narrowing);
  let rules = base.rules.slice();
  const riskDefaults = { ...base.riskDefaults };
  if (n.readOnly) {
    rules = rules.filter((rule) => rule.action !== "allow" || rule.kind === "fileRead");
    for (const risk of NON_READ_RISKS) riskDefaults[risk] = "deny";
  }
  const extra = [...(n.deny || []).map((r) => ({ ...r, action: "deny", note: "sub-agent narrowing" })), ...(n.ask || []).map((r) => ({ ...r, action: "ask", note: "sub-agent narrowing" }))];
  const sandbox = { ...(base.sandbox || {}) };
  if (n.network && NETWORK_ORDER[n.network] < NETWORK_ORDER[sandbox.network || "allowlist"]) sandbox.network = n.network;
  if (n.hosts) sandbox.hosts = (sandbox.hosts || []).filter((h) => n.hosts.includes(h));
  const narrowed = normalizeProfile({
    ...base,
    useSavedPasswords: false,
    id: `${base.id}-sub`.slice(0, 64),
    name: `${base.name} (sub-agent)`.slice(0, 80),
    rules: [...extra, ...rules],
    riskDefaults,
    sandbox,
  });
  return { ...narrowed, sourceId: base.sourceId || base.id, subAgentOf: base.id };
}

/** Proves `child` is no wider than `parent` for the parts a narrowing can touch. */
export function isNarrowerOrEqual(parent, child) {
  if (child.useSavedPasswords === true) return false;
  for (const [risk, value] of Object.entries(parent.riskDefaults || {})) {
    if (DECISION_ORDER[child.riskDefaults?.[risk] ?? value] < DECISION_ORDER[value]) return false;
  }
  const parentAllows = new Set((parent.rules || []).filter((r) => r.action === "allow").map((r) => `${r.kind}\u0000${r.pattern}\u0000${r.scope || ""}`));
  if ((child.rules || []).some((r) => r.action === "allow" && !parentAllows.has(`${r.kind}\u0000${r.pattern}\u0000${r.scope || ""}`))) return false;
  const parentDenies = (parent.rules || []).filter((r) => r.action !== "allow");
  for (const rule of parentDenies) {
    if (!(child.rules || []).some((r) => r.kind === rule.kind && r.pattern === rule.pattern && DECISION_ORDER[r.action] >= DECISION_ORDER[rule.action])) return false;
  }
  return NETWORK_ORDER[child.sandbox?.network || "allowlist"] <= NETWORK_ORDER[parent.sandbox?.network || "allowlist"];
}

/** The sub-agent's run mode: the parent's or stricter; never auto unless the parent is. */
export function narrowMode(parentMode = "assisted", requested = null) {
  const parent = MODE_ORDER[parentMode] === undefined ? "assisted" : parentMode;
  if (!requested || requested === "inherit") return parent;
  // "auto" is never requested: a sub-agent only runs in auto by inheriting it.
  if (requested === "auto" || MODE_ORDER[requested] === undefined) throw new Error("mode must be inherit, assisted or locked.");
  return MODE_ORDER[requested] >= MODE_ORDER[parent] ? requested : parent;
}

/** The tools a sub-agent may call: its allowlist (if any) within the parent's own set. */
export function narrowTools(parentTools, requested) {
  if (!requested || !requested.length) return parentTools ? [...parentTools] : null;
  const allowed = requested.map(String);
  return parentTools ? allowed.filter((name) => parentTools.includes(name)) : allowed;
}
