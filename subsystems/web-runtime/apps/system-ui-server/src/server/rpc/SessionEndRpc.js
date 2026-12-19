import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";

// Busy work at logout / restart / shutdown, and "do it when these finish".
// Apps register what is busy; the desktop asks the person; the Assistant can list, schedule and
// cancel but never answers the person's dialog for them.
const activity = {
  id: z.string().min(1).max(160).regex(/^[A-Za-z0-9][A-Za-z0-9:._@/-]*$/u).optional(),
  app: z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/u).optional(),
  label: z.string().min(1).max(160),
  kind: z.enum(["resumes", "interrupts", "unsaved"]),
  policy: z.enum(["resume", "save", "lost"]).optional(),
  etaMs: z.number().int().min(0).max(7 * 24 * 3600 * 1000).optional(),
  ttlMs: z.number().int().min(1000).max(24 * 3600 * 1000).optional(),
};
const deadline = {
  deadlineMinutes: z.number().int().min(1).max(7 * 24 * 60).optional(),
  deadlineAt: z.string().max(40).optional(),
};
const ACTION = z.enum(["logout", "reboot", "poweroff"]);

export default class SessionEndRpc extends BaseRpc {
  static agentScope = "global";

  async _service() { return this.appServer.getService("SessionEndService"); }

  _owner() { return this.socket?.id || null; }

  _bindOwner(service) {
    const owner = this._owner();
    // The connection closing is its app going away: its activities go with it (watched once).
    if (owner && this.socket?.on && !SessionEndRpc._watched.has(owner)) {
      SessionEndRpc._watched.add(owner);
      this.socket.on("disconnect", () => { SessionEndRpc._watched.delete(owner); service.releaseOwner(owner); });
    }
    return owner;
  }

  _inJob() { return Boolean(this.appServer.jobGrants?.current?.()); }

  @rpcMethod({ permission: "system-only", agent: false, risk: "local-write",
    description: "An app registers busy work the person should hear about before a logout, restart or shutdown: kind resumes (pauses and resumes), interrupts (cut off) or unsaved; policy resume, save or lost. Bound to this connection (released when it closes); ttlMs makes it a lease renewed by update. Re-registering the same id replaces it.",
    schema: z.object(activity).strict(),
  })
  async register(params, context) {
    const service = await this._service();
    const owner = this._bindOwner(service);
    const app = params.app || context?.identity?.appId || "app";
    return service.register({ ...params, app }, { owner });
  }

  @rpcMethod({ permission: "system-only", agent: false, risk: "local-write",
    description: "Update a registered activity's label, kind or expected end, and renew its lease.",
    schema: z.object({ id: activity.id.unwrap(), label: activity.label.optional(), kind: activity.kind.optional(), etaMs: activity.etaMs, ttlMs: activity.ttlMs }).strict(),
  })
  async update({ id, ...patch }) {
    return (await this._service()).update(id, patch, { owner: this._owner() });
  }

  @rpcMethod({ permission: "system-only", agent: false, risk: "local-write",
    description: "The activity is finished (outcome done) or failed.",
    schema: z.object({ id: activity.id.unwrap(), outcome: z.enum(["done", "failed"]).optional() }).strict(),
  })
  async release({ id, outcome = "done" }) {
    return { released: (await this._service()).release(id, { outcome, owner: this._owner() }) };
  }

  @rpcMethod({ permission: "system-only", risk: "read",
    description: "What is still busy and would be paused, cut off or lost by a logout, restart or shutdown, grouped by app, and any scheduled one (\"restart when these finish\") with what it still waits for.",
    intents: ["what is still running", "is anything still busy", "can I restart now", "what would I lose if I shut down", "is a restart scheduled"],
    schema: z.object({}).strict().optional(),
  })
  async list() {
    const service = await this._service();
    return { groups: service.registry.groups(), schedule: service.getSchedule() };
  }

  @rpcMethod({ permission: "system-only", risk: "local-write", check: "SessionEndRpc.list",
    description: "Log out, restart or shut down automatically once everything busy now has finished (new work started later does not delay it; unsaved work makes it ask the person again). Optional deadline: deadlineMinutes or deadlineAt (ISO time). A notice with Cancel comes 60 s before. Replaces any earlier schedule.",
    intents: ["restart when the downloads finish", "shut down when everything is done", "log me out when the render finishes", "restart after these tasks, at the latest in an hour"],
    example: { action: "reboot", deadlineMinutes: 60 },
    schema: z.object({ action: ACTION, ...deadline }).strict(),
  })
  async schedule({ action, deadlineMinutes, deadlineAt }) {
    return (await this._service()).schedule(action, {
      deadlineMs: deadlineMinutes ? deadlineMinutes * 60_000 : null,
      deadlineAt: deadlineAt || null,
      origin: this._inJob() ? "assistant" : "desktop",
    });
  }

  @rpcMethod({ permission: "system-only", risk: "local-write", check: "SessionEndRpc.list",
    description: "Cancel a scheduled logout, restart or shutdown.",
    intents: ["cancel the scheduled restart", "don't shut down after all", "stop the scheduled logout"],
    schema: z.object({}).strict().optional(),
  })
  async cancelSchedule() {
    return (await this._service()).cancelSchedule();
  }

  @rpcMethod({ permission: "system-only", agent: false, risk: "read",
    description: "A desktop surface claims the person's dialog for a logout/restart/shutdown request (only one surface shows it).",
    schema: z.object({ requestId: z.string().min(1).max(80) }).strict(),
  })
  async claim({ requestId }) {
    return (await this._service()).claim(requestId, this._owner() || "local");
  }

  @rpcMethod({ permission: "system-only", agent: false, risk: "local-write",
    description: "The person's answer in the session-end dialog: cancel, now (do it anyway) or when-done (with an optional deadline).",
    schema: z.object({ requestId: z.string().min(1).max(80), decision: z.enum(["cancel", "now", "when-done"]), ...deadline }).strict(),
  })
  async decide({ requestId, decision, deadlineMinutes, deadlineAt }) {
    // The dialog is the person's: a job (an Assistant turn, sub-agent or workflow) never answers it.
    if (this._inJob()) throw Object.assign(new Error("Only the person answers this; tell them what is still running."), { code: "FORBIDDEN" });
    return (await this._service()).decide(requestId, decision, { deadlineMs: deadlineMinutes ? deadlineMinutes * 60_000 : null, deadlineAt: deadlineAt || null });
  }
}

SessionEndRpc._watched = new Set();
