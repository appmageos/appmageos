// Windows whose page stopped responding, as the native shell reports them (through
// the desktop page's WindowResponsivenessBridge). In memory only: a frozen window is a live
// condition, not history (the shell's diagnostics go to the journal, tag appmage-window-hang).

const STATES = new Set(["unresponsive", "diagnosed", "prompted", "waiting", "stuck", "reloaded", "recovered"]);
const KEEP_RECOVERED_MS = 10 * 60 * 1000;
const MAX_WINDOWS = 64;

/** Only the fields worth keeping from a diagnosis (no thread dumps in the RPC answer). */
function summarize(diagnosis) {
  if (!diagnosis || typeof diagnosis !== "object") return undefined;
  const procs = Array.isArray(diagnosis.webProcesses) ? diagnosis.webProcesses : [];
  return {
    stuckPids: Array.isArray(diagnosis.stuckPids) ? diagnosis.stuckPids.slice(0, 8) : [],
    stuck: procs.filter((p) => p?.stuck).slice(0, 8).map((p) => ({ pid: p.pid, reason: p.reason, wchan: p.wchan, state: p.state })),
  };
}

export class FrozenWindows {
  constructor({ now = () => Date.now() } = {}) {
    this.now = now;
    this.windows = new Map();
  }

  /** Records one report; answers the window's entry, or null for a malformed report. */
  report({ window, appId, kind, state, diagnosis } = {}) {
    if (typeof window !== "string" || !window || !STATES.has(state)) return null;
    const at = this.now();
    const previous = this.windows.get(window);
    const entry = {
      window,
      appId: typeof appId === "string" ? appId : previous?.appId || "",
      kind: kind === "shell" ? "shell" : "app",
      state,
      since: state === "recovered" || !previous || previous.state === "recovered" ? at : previous.since,
      updatedAt: at,
      reloads: (previous?.reloads || 0) + (state === "reloaded" ? 1 : 0),
      diagnosis: summarize(diagnosis) || previous?.diagnosis,
    };
    this.windows.set(window, entry);
    this.prune(at);
    return entry;
  }

  prune(at = this.now()) {
    for (const [id, entry] of this.windows) {
      if (entry.state === "recovered" && at - entry.updatedAt > KEEP_RECOVERED_MS) this.windows.delete(id);
    }
    while (this.windows.size > MAX_WINDOWS) this.windows.delete(this.windows.keys().next().value);
  }

  /** Windows frozen now (and, with recent: true, those that recovered in the last minutes). */
  list({ recent = false } = {}) {
    this.prune();
    return [...this.windows.values()]
      .filter((entry) => recent || entry.state !== "recovered")
      .map((entry) => ({ ...entry, frozenForMs: entry.state === "recovered" ? 0 : this.now() - entry.since }));
  }

  /** The watched window for an app id or a window id ("org.appmage.Agent", "agent", a window id). */
  find(target) {
    const wanted = String(target || "").trim().toLowerCase();
    if (!wanted) return null;
    const entries = [...this.windows.values()];
    return entries.find((e) => e.window.toLowerCase() === wanted)
      || entries.find((e) => e.appId.toLowerCase() === wanted)
      || entries.find((e) => e.appId.toLowerCase().split(".").pop() === wanted)
      || null;
  }
}
