// One way to run a confirmed long action ("Leave my account, after confirmation,
// is static for a while"). The action's control is disabled at once (no second press), and after
// ~150 ms, so quick actions do not flicker, it shows that it is working: the control is marked
// aria-busy and shows a spinner and the step's label, and the step is announced to screen readers
// through one shared polite live region. fn(step) may name each step ("Signing this computer out…").
// The result is { ok, value, error }: a thrown error, or a result with ok === false, is a failure
// the caller shows (it is announced assertively here too). Nothing is retried or swallowed silently.
//
// Two ways to use it:
//   - DOM: runWithProgress(button, label, fn, { lock: card }) changes the button (and disables the
//     controls in `lock`) directly, and puts them back afterwards.
//   - State: runWithProgress(null, label, fn, { onChange }) for components that repaint from their
//     own state; onChange({ busy, shown, label, ok, error }) is called on every change.

const STYLE_ID = "appmage-progress-action-style";
const REGION_ID = "appmage-progress-live-region";
const CONTROLS = "button, input, select, textarea, [role=button]";

export const PROGRESS_DELAY_MS = 150;

function ensureStyle(doc) {
  if (!doc?.head || doc.getElementById(STYLE_ID)) return;
  const style = doc.createElement("style");
  style.id = STYLE_ID;
  style.textContent = `
    .os-progress-spinner { display:inline-block; inline-size:1em; block-size:1em; margin-inline-end:0.4em; vertical-align:-0.15em;
      border:2px solid currentColor; border-inline-end-color:transparent; border-radius:50%; animation:os-progress-spin 0.8s linear infinite; }
    [aria-busy="true"][data-progress-shown] { cursor:progress; }
    @keyframes os-progress-spin { to { transform:rotate(360deg); } }
    @media (prefers-reduced-motion: reduce) { .os-progress-spinner { animation-duration:2.4s; } }`;
  doc.head.append(style);
}

/** Says `text` to screen readers through one shared live region (assertive for errors). */
export function announce(text, { assertive = false, doc = globalThis.document } = {}) {
  if (!doc?.body || !text) return;
  let region = doc.getElementById(REGION_ID);
  if (!region) {
    region = doc.createElement("div");
    region.id = REGION_ID;
    region.setAttribute("aria-atomic", "true");
    region.style.cssText = "position:absolute;inline-size:1px;block-size:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap";
    doc.body.append(region);
  }
  region.setAttribute("role", assertive ? "alert" : "status");
  region.setAttribute("aria-live", assertive ? "assertive" : "polite");
  region.textContent = "";
  // A fresh text node after clearing, so the same words twice are still announced.
  setTimeout(() => { region.textContent = String(text); }, 30);
}

/** The progress markup for a control that repaints itself (the spinner plus the step's label). */
export function progressLabelHtml(label, esc = (s) => String(s)) {
  return `<span class="os-progress-spinner" aria-hidden="true"></span>${esc(label)}`;
}

function errorText(error) {
  if (!error) return "";
  if (typeof error === "string") return error;
  return error.message || error.error || String(error);
}

export async function runWithProgress(target, label, fn, options = {}) {
  const { delayMs = PROGRESS_DELAY_MS, onChange = null, lock = null, log = null, doc = globalThis.document, failedText = "That did not work." } = options;
  const button = target && typeof target === "object" && "disabled" in target ? target : null;
  const state = { busy: true, shown: false, label: String(label || ""), ok: undefined, error: "" };
  ensureStyle(doc);
  const saved = button ? { html: button.innerHTML, disabled: button.disabled } : null;
  const locked = [];
  if (lock?.querySelectorAll) {
    for (const el of lock.querySelectorAll(CONTROLS)) {
      if (el === button || el.disabled) continue;
      el.disabled = true;
      locked.push(el);
    }
    lock.setAttribute?.("aria-busy", "true");
  }
  const paintButton = () => {
    if (!button) return;
    if (state.busy) {
      button.disabled = true;
      button.setAttribute("aria-busy", "true");
      if (state.shown) {
        button.setAttribute("data-progress-shown", "");
        button.innerHTML = progressLabelHtml(state.label, (s) => { const n = doc.createElement("span"); n.textContent = s; return n.innerHTML; });
      }
    } else {
      button.removeAttribute("aria-busy");
      button.removeAttribute("data-progress-shown");
      if (saved) { button.innerHTML = saved.html; button.disabled = saved.disabled; }
    }
  };
  const emit = () => {
    paintButton();
    try { onChange?.({ ...state }); } catch (error) { log?.warn?.("progress onChange failed", error); }
  };
  emit();
  const timer = setTimeout(() => {
    if (!state.busy) return;
    state.shown = true;
    emit();
    announce(state.label, { doc });
  }, delayMs);
  const step = (text) => {
    if (!state.busy || !text) return;
    state.label = String(text);
    emit();
    if (state.shown) announce(state.label, { doc });
  };
  let value;
  try {
    value = await fn(step);
    state.ok = !(value && typeof value === "object" && value.ok === false);
    if (!state.ok) state.error = errorText(value.error) || failedText;
  } catch (error) {
    state.ok = false;
    state.error = errorText(error) || failedText;
    log?.warn?.(`${state.label || "Action"} failed:`, state.error);
  } finally {
    clearTimeout(timer);
    state.busy = false;
    for (const el of locked) el.disabled = false;
    if (lock?.removeAttribute) lock.removeAttribute("aria-busy");
    emit();
  }
  if (!state.ok) announce(state.error, { assertive: true, doc });
  return { ok: state.ok, value, error: state.error };
}
