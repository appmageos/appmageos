// The logout / restart / shutdown dialog for busy work. The server opens a request
// when something is still busy (SessionEndService.begin) and emits `session-end:confirm`; one
// desktop surface claims it and asks the person: Cancel (nothing happens), Do it anyway, or When
// these finish (optionally at the latest after a time limit). Only the person's answer decides.
// The same request carries Suspend while a remote session is connected (Cancel / Suspend
// anyway).

const TITLES = { logout: "Log out?", reboot: "Restart?", poweroff: "Shut down?" };
const ANYWAY = { logout: "Log out anyway", reboot: "Restart anyway", poweroff: "Shut down anyway" };
const OUTCOME = {
  resume: "pauses and resumes after you log in",
  save: "saves its state first",
  lost: "will be stopped",
};
const UNSAVED = "unsaved changes will be lost";
export const DEADLINES = [
  { value: "0", label: "No time limit" },
  { value: "15", label: "At most 15 minutes" },
  { value: "30", label: "At most 30 minutes" },
  { value: "60", label: "At most 1 hour" },
  { value: "120", label: "At most 2 hours" },
];

/** Plain text for the dialog: one line per activity, grouped by app. */
export function describeGroups(groups = [], t = (s) => s) {
  const lines = [];
  for (const group of groups) {
    lines.push(`${group.appName || group.app}:`);
    for (const activity of group.activities || []) {
      const what = activity.kind === "unsaved" ? t(UNSAVED) : t(OUTCOME[activity.policy] || OUTCOME.lost);
      lines.push(`  • ${t(activity.label)} — ${what}`);
    }
  }
  return lines.join("\n");
}

/**
 * What the dialog service returned: the chosen action's value or the select's value as a string,
 * null for Cancel/close (live 2026-12-06); older shapes ({action, payload|value}) still read.
 */
export function chosen(result) {
  if (result === null || result === undefined || result === false) return null;
  if (typeof result === "string") return result;
  if (result.action === "cancel" || result.cancelled) return null;
  return result.payload?.value ?? result.value ?? result.action ?? null;
}

export class SessionEndPrompt {
  /** @param {{ rpc: Function, t: Function, showDialog: Function, log?: object }} host */
  constructor(host) {
    this.host = host;
    this.open = new Set();
  }

  get log() { return this.host.log || (this._log ||= new window.Logger(this.constructor.name)); }

  attach(socket) {
    if (!socket?.on || this._socket) return;
    this._socket = socket;
    this._onConfirm = (data) => this.show(data).catch((error) => this.log.warn("Session-end dialog failed", error?.message || error));
    socket.on("session-end:confirm", this._onConfirm);
  }

  detach() {
    if (this._socket && this._onConfirm) this._socket.off?.("session-end:confirm", this._onConfirm);
    this._socket = null;
  }

  async show({ requestId } = {}) {
    if (!requestId || this.open.has(requestId)) return null;
    const { rpc, t, showDialog } = this.host;
    const claim = await rpc("SessionEndRpc.claim", { requestId });
    if (!claim?.claimed) return null;
    this.open.add(requestId);
    try {
      const request = claim.request;
      // Suspend while a remote session is connected: the person can still go ahead.
      if (request.action === "suspend") {
        const res = await showDialog("choice", t("A remote session is connected. Suspending stops remote access until someone wakes this computer at the machine."), {
          title: t("Suspend?"),
          isDestructive: true,
          humanOnly: true,
          actions: [
            { id: "cancel", value: "cancel", label: t("Cancel"), primary: true },
            { id: "now", value: "now", label: t("Suspend anyway"), tone: "danger" },
          ],
        });
        return rpc("SessionEndRpc.decide", { requestId, decision: chosen(res) === "now" ? "now" : "cancel" });
      }
      const intro = request.reason === "unsaved"
        ? t("Everything you were waiting for has finished, but there is unsaved work:")
        : t("These are still going on:");
      const res = await showDialog("choice", `${intro}\n\n${describeGroups(request.groups, t)}`, {
        title: t(TITLES[request.action] || "Log out?"),
        isDestructive: true,
        humanOnly: true, // the person's answer: the Assistant cannot press these
        actions: [
          { id: "cancel", value: "cancel", label: t("Cancel") },
          { id: "when-done", value: "when-done", label: t("When these finish"), primary: true },
          { id: "now", value: "now", label: t(ANYWAY[request.action] || "Do it anyway"), tone: "danger" },
        ],
      });
      const decision = chosen(res) || "cancel";
      if (decision === "when-done") {
        const limit = await showDialog("choice", t("Do it when these finish. Set a time limit?"), {
          title: t(TITLES[request.action] || "Log out?"),
          inputLabel: t("Time limit"),
          options: DEADLINES.map((d) => ({ value: d.value, label: t(d.label) })),
          defaultValue: "0",
          labels: { primary: t("Schedule it"), secondary: t("Cancel") },
          humanOnly: true,
        });
        const picked = chosen(limit);
        if (picked === null || picked === "cancel") return rpc("SessionEndRpc.decide", { requestId, decision: "cancel" });
        const minutes = Number(picked) || 0;
        return rpc("SessionEndRpc.decide", { requestId, decision: "when-done", ...(minutes ? { deadlineMinutes: minutes } : {}) });
      }
      return rpc("SessionEndRpc.decide", { requestId, decision: decision === "now" ? "now" : "cancel" });
    } finally {
      this.open.delete(requestId);
    }
  }
}
