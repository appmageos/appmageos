// The one logout / restart / shutdown dialog for everything that is open: unsaved work, programs in
// terminals, virtual machines and busy work. The server opens a request (SessionEndService.begin) and emits
// `session-end:confirm`; one desktop surface claims it and asks the person: Cancel (nothing
// happens), Save and do it (when a window can save), Do it anyway, or When these finish (when
// something finishes by itself; optionally at the latest after a time limit). Only the person's
// answer decides.
// The same request carries Suspend while a remote session is connected (Cancel / Suspend
// anyway).

const TITLES = { logout: "Log out?", reboot: "Restart?", poweroff: "Shut down?" };
const ANYWAY = { logout: "Log out anyway", reboot: "Restart anyway", poweroff: "Shut down anyway" };
const SAVE = { logout: "Save and log out", reboot: "Save and restart", poweroff: "Save and shut down" };
const OUTCOME = {
  resume: "pauses and resumes after you log in",
  save: "saves its state first",
  lost: "will be stopped",
};
const UNSAVED = "unsaved changes will be lost";
const ERASED = "will be stopped and deleted with everything in it";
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
      const what = activity.kind === "unsaved" ? t(UNSAVED) : activity.erased ? t(ERASED) : t(OUTCOME[activity.policy] || OUTCOME.lost);
      lines.push(`  • ${activity.program || t(activity.label)} — ${what}`);
    }
  }
  return lines.join("\n");
}

/** The sentence above the list: what kind of things are in it, and why it is asked now. */
export function introFor(reason, activities) {
  const unsaved = activities.some((activity) => activity.kind === "unsaved");
  if (reason === "not-saved") return "Some work could not be saved because its window did not answer:";
  if (reason === "unsaved") return unsaved ? "Everything you were waiting for has finished, but there is unsaved work:" : "Everything you were waiting for has finished, but something else is running:";
  if (!unsaved) return "These are still going on:";
  return activities.every((activity) => activity.kind === "unsaved") ? "There is unsaved work:" : "There is unsaved work, and something is still running:";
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
    this.again = new Set(); // asked once more while its earlier answer was still on its way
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
    if (!requestId) return null;
    if (this.open.has(requestId)) { this.again.add(requestId); return null; }
    this.open.add(requestId);
    let answer;
    try { answer = await this._ask(requestId); }
    finally { this.open.delete(requestId); }
    return this.again.delete(requestId) ? (await this.show({ requestId })) || answer : answer;
  }

  async _ask(requestId) {
    const { rpc, t, showDialog } = this.host;
    let claim = null;
    try { claim = await rpc("SessionEndRpc.claim", { requestId }); }
    catch (error) { if (error?.code !== "NOT_FOUND") throw error; } // answered meanwhile
    if (!claim?.claimed) return null;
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
    const activities = request.groups.flatMap((group) => group.activities || []);
    const canSave = activities.some((activity) => activity.review);
    const canFinish = activities.some((activity) => activity.kind !== "unsaved");
    const res = await showDialog("choice", `${t(introFor(request.reason, activities))}\n\n${describeGroups(request.groups, t)}`, {
      title: t(TITLES[request.action] || "Log out?"),
      isDestructive: true,
      humanOnly: true, // the person's answer: the Assistant cannot press these
      actions: [
        { id: "cancel", value: "cancel", label: t("Cancel") },
        ...(canFinish ? [{ id: "when-done", value: "when-done", label: t("When these finish"), primary: !canSave }] : []),
        { id: "now", value: "now", label: t(ANYWAY[request.action] || "Do it anyway"), tone: "danger" },
        ...(canSave ? [{ id: "save", value: "save", label: t(SAVE[request.action] || "Save"), primary: true }] : []),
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
    return rpc("SessionEndRpc.decide", { requestId, decision: ["now", "save"].includes(decision) ? decision : "cancel" });
  }
}
