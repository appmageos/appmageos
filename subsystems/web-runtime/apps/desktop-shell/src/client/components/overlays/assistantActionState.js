// The action strip's state -- the Assistant's last few steps, each with its result and,
// for a settings change, the history id its Undo puts back. Pure, for tests; the
// overlay renders it. Events: "assistant:action" (a step started or finished),
// "assistant:settings-change" (a change the Assistant made was recorded).

export const MAX_STEPS = 3;

export function initialActionState() {
  return { steps: [] };
}

const keep = (steps) => steps.slice(-MAX_STEPS);

/** A step started or finished: update it in place, or add it. */
export function applyAction(state, action = {}) {
  if (!action || !action.callId) return state;
  const steps = state.steps.slice();
  const at = steps.findIndex((s) => s.callId === action.callId);
  const next = {
    ...(at >= 0 ? steps[at] : {}),
    callId: action.callId,
    threadId: action.threadId || (at >= 0 ? steps[at].threadId : null),
    // A recorded change's own words ("Reduce motion: false → true") win over the step's, whichever
    // event arrived first (live, the history event can come before the step's "finished").
    label: (at >= 0 && steps[at].undoId ? steps[at].label : action.label) || (at >= 0 ? steps[at].label : ""),
    status: action.status || "working",
    ...(action.whole ? { whole: true } : {}), // shown on as many lines as it needs, never cut
    target: action.target || (at >= 0 ? steps[at].target : { kind: "step" }),
  };
  if (at >= 0) steps[at] = next; else steps.push(next);
  return { ...state, steps: keep(steps) };
}

const show = (value) => String(value ?? "").replace(/^"(.*)"$/u, "$1");

/** "appearance.iconTheme" -> "Icon theme": a setting with no plain label, without its id. */
const keyWords = (setting) => {
  const text = String(setting || "").split(".").pop().replace(/([a-z0-9])([A-Z])/gu, "$1 $2").replace(/[_-]+/gu, " ").trim().toLowerCase();
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : "";
};

/**
 * The words for a recorded change: "Desktop style: Orion → Windows", "Reduce motion: off → on".
 * Plain names only (2026-12-10 showcase: "appearance.themeId: orion → redmond-mic…"): the
 * setting's label and its values' names; a change with a label leads.
 */
export function changeLabel(change = {}) {
  const list = Array.isArray(change.changes) ? change.changes : [];
  if (!list.length) return "";
  const first = list.find((c) => c.label) || list[0];
  // "Reduce motion (animations off when true)" -> "Reduce motion": the strip is one short line.
  const name = String(first.label || "").split(" (")[0] || keyWords(first.setting);
  const value = (named, raw) => {
    if (named) return named;
    const text = show(raw);
    return text === "true" ? "on" : text === "false" ? "off" : text;
  };
  const text = first.note ? name : `${name}: ${value(first.fromName, first.from)} → ${value(first.toName, first.to)}`;
  return list.length > 1 ? `${text} (+${list.length - 1})` : text;
}

/**
 * A change the Assistant made was recorded: the latest settings step without an Undo gets this
 * change's id and its plain label; with no such step (a change from a command the strip did not
 * see), the change is its own step. An undo marks the change it undid.
 */
export function applySettingsChange(state, change = {}) {
  if (!change || !change.id) return state;
  if (change.undoOf) return markUndone(state, change.undoOf);
  const steps = state.steps.slice();
  let at = -1;
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const s = steps[i];
    if (s.target?.kind === "setting" && !s.undoId && s.status !== "failed" && (!s.target.group || s.target.group === change.group)) { at = i; break; }
  }
  const label = changeLabel(change) || (at >= 0 ? steps[at].label : "");
  if (at >= 0) {
    steps[at] = { ...steps[at], undoId: change.id, label, status: steps[at].status === "working" ? "done" : steps[at].status };
  } else {
    steps.push({ callId: `change-${change.id}`, threadId: null, label, status: "done", target: { kind: "setting", group: change.group || null }, undoId: change.id });
  }
  return { ...state, steps: keep(steps) };
}

export function markUndone(state, undoId) {
  return { ...state, steps: state.steps.map((s) => (s.undoId === undoId ? { ...s, undone: true } : s)) };
}

/** Whether any step is still running (the strip stays up and offers Stop). */
export function working(state) {
  return state.steps.some((s) => s.status === "working");
}
