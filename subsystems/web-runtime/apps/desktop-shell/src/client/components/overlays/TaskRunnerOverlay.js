import { DesktopComponentBase } from "@appmage/app-sdk/component";
import { contractError } from "@appmage/app-sdk/component";
import { overlayBus } from "@appmage/app-sdk/hosting";
import { validateBackgroundTasks, backgroundHistorySnapshot, backgroundTaskIdentity, assertBackgroundTaskIdentity, taskControlAvailable, taskIdentitySchema, INTERACTION_ACTIONS } from "@appmage/app-sdk/tasks";
import { createTransientTargetGuard, transientTargetSchema } from "../../DesktopTransientTarget.js";
import { command, state } from "@appmage/app-sdk/component";

const operations = ["pause", "resume", "cancel", "remove"];
const targetInput = { type: "object", additionalProperties: false, required: ["target"], properties: { target: transientTargetSchema } };
export function decisionRecord(record, { requestId, generation, action }) {
  if (!record || record.requestId !== requestId) throw contractError("TARGET_NOT_FOUND", "The decision no longer exists");
  if (record.generation !== generation || record.state !== "pending") throw contractError("STALE_TARGET", "The decision generation changed");
  if (!record.actions?.includes(action)) throw contractError("CONTROL_NOT_ACTIONABLE", "The decision action is not allowed");
  return record;
}

export class TaskRunnerOverlay extends DesktopComponentBase {
  _transient = createTransientTargetGuard(this, () => this.element, "Background Operations");
  _historyReceipt = null;

  taskState = state({
    id: "desktop.tasks.state", description: "Exact Tasks popup, bounded opaque task and decision identities, observed capabilities and canonical readiness. No paths, descriptions, arbitrary metadata or process-termination claims."
  }, function () {
    const tasks = this.tasks.filter(task => this.isTaskForCentralRunner(task));
    return { active: this._transient.ready(), target: this._transient.current(), coverage: "partial",
      readiness: this.loading ? "loading" : this.dataReady ? "ready" : this.loadError ? "error" : "not-loaded",
      errorCode: this.loadError?.code || (this.loadError ? "STATE_UNAVAILABLE" : null),
      operationErrorCode: this.operationError?.code || (this.operationError ? "OPERATION_FAILED" : null),
      tasks: { total: tasks.length, truncated: tasks.length > 100, items: tasks.slice(0, 100).map(task => ({
        id: task.id, startTime: task.startTime, systemJob: task.systemJob === true, status: task.status,
        phase: typeof task.phase === "string" ? task.phase.slice(0, 80) : null,
        progress: !task.metadata?.indeterminate && Number.isFinite(task.progress) ? Math.max(0, Math.min(100, task.progress)) : null,
        appId: typeof task.appId === "string" && /^org\.appmage\.[A-Za-z0-9]+$/u.test(task.appId) ? task.appId : null,
        operations: operations.filter(operation => taskControlAvailable(task, operation))
      })) },
      history: { count: this.history.targets.length, revision: this.history.revision },
      decisions: { total: this.interactions.length, truncated: this.interactions.length > 100,
        items: this.interactions.slice(0, 100).map(record => ({ requestId: record.requestId, generation: record.generation,
          severity: record.severity || null, actions: record.actions, requiredAuthority: record.requiredAuthority || null })) }
    };
  });

  refreshInventory = command({
    id: "desktop.tasks.refresh", risk: "local-write", description: "Read canonical background task and decision inventories. A failed read is unknown, never empty success.",
    inputSchema: targetInput, timeoutMs: 30_000,
    enabled() { return this._transient.ready(); },
    verify({ target }, _result, { signal }) { this.assertInventoryReady(target, signal); return { passed: true, scope: "canonical-inventory" }; }
  }, function ({ target }, { signal }) {
    return this.runTaskOperation(async () => {
      this._transient.assert(target, signal); await this.refreshData({ strict: true, fresh: true }); this.assertInventoryReady(target, signal); return { observed: true };
    });
  });

  controlJob = command({
    id: "desktop.tasks.job.control", risk: "local-write", description: "Control one exact observed job. Readback verifies task-model state or cancellation-requested phase, not physical process termination. Root jobs cannot pause/resume.",
    inputSchema: { type: "object", additionalProperties: false, required: ["target", "job", "operation"], properties: { target: transientTargetSchema, job: taskIdentitySchema, operation: { type: "string", enum: operations } } },
    enabled() { return this._transient.ready() && this.dataReady; }, timeoutMs: 30_000,
    verify({ target, job, operation }, _result, { signal }) {
      return this.runTaskOperation(async () => {
        this._transient.assert(target, signal); await this.refreshData({ strict: true, fresh: true }); this.assertInventoryReady(target, signal);
        const after = this.tasks.find(task => task.id === job.id && task.startTime === job.startTime && (task.systemJob === true) === job.systemJob);
        if (operation === "remove") {
          if (after) throw contractError("VERIFICATION_FAILED", "The removed job is still in canonical history");
          return { passed: true, scope: "canonical-history" };
        }
        const passed = after && (operation === "pause" ? after.status === "paused" : operation === "resume" ? after.status === "running" : after.status === "cancelled" || (job.systemJob && after.phase === "cancelling"));
        if (!passed) throw contractError("VERIFICATION_FAILED", "The backend acknowledgement did not become the requested task state");
        return { passed: true, scope: job.systemJob && after?.phase === "cancelling" ? "cancellation-requested" : "canonical-task-model" };
      });
    }
  }, function ({ target, job, operation }, { signal }) {
    return this.runTaskOperation(async () => {
      this.assertInventoryReady(target, signal); await this.refreshData({ strict: true, fresh: true }); this.assertInventoryReady(target, signal);
      const record = this.readTaskRecord(job);
      if (!taskControlAvailable(record, operation)) throw contractError("CONTROL_NOT_ACTIONABLE", "The observed job does not support this operation");
      const ack = await this.rpc(`TaskRunnerRpc.${operation === "remove" ? "removeTask" : `${operation}Task`}`, { id: job.id, expected: job });
      this._transient.assert(target, signal);
      const rootCancellation = operation === "cancel" && job.systemJob && ack?.id === job.id && ack.startTime === job.startTime && ["running", "cancelled"].includes(ack.status);
      if (ack?.success !== true && !rootCancellation) throw contractError("TASK_CONTROL_FAILED", "The owning backend did not confirm the operation");
      return { operation, job };
    });
  });

  clearObservedHistory = command({
    id: "desktop.tasks.history.clear", risk: "destructive", description: "Clear only the exact observed terminal-task snapshot by revision. Active and newly completed jobs are preserved; partial store failure remains failure.",
    inputSchema: { type: "object", additionalProperties: false, required: ["target", "revision"], properties: { target: transientTargetSchema, revision: { type: "string", maxLength: 64 } } },
    enabled() { return this._transient.ready() && this.dataReady && this.history.targets.length > 0; }, timeoutMs: 30_000,
    verify({ target }, result, { signal }) {
      return this.runTaskOperation(async () => {
        this._transient.assert(target, signal); await this.refreshData({ strict: true, fresh: true }); this.assertInventoryReady(target, signal);
        if (!this._historyReceipt || this._historyReceipt.revision !== result.revision) throw contractError("VERIFICATION_FAILED", "Task history verification snapshot is unavailable");
        const passed = this._historyReceipt.targets.every(expected => !this.tasks.some(task => task.id === expected.id && task.startTime === expected.startTime && (task.systemJob === true) === expected.systemJob));
        this._historyReceipt = null;
        if (!passed) throw contractError("VERIFICATION_FAILED", "The owning backend still reports removed task history");
        return { passed: true, scope: "canonical-history" };
      });
    }
  }, function ({ target, revision }, { signal }) {
    return this.runTaskOperation(async () => {
      if (!/^[0-9a-f]{64}$/u.test(revision)) throw contractError("INVALID_COMMAND_INPUT", "A SHA-256 history revision is required");
      this._historyReceipt = null;
      this.assertInventoryReady(target, signal); await this.refreshData({ strict: true, fresh: true }); this.assertInventoryReady(target, signal);
      if (this.history.revision !== revision) throw contractError("STALE_TARGET", "Task history changed before clear");
      const targets = this.history.targets;
      for (let offset = 0; offset < targets.length; offset += 256) {
        this._transient.assert(target, signal);
        const ack = await this.rpc("TaskRunnerRpc.clearHistory", { targets: targets.slice(offset, offset + 256) });
        if (ack?.success !== true) throw contractError("HISTORY_CLEAR_FAILED", "History removal was not confirmed; earlier batches may have changed");
      }
      this._transient.assert(target, signal); this._historyReceipt = { revision, targets }; return { revision, removedCount: targets.length };
    });
  });

  respondToInteraction = command({
    id: "desktop.tasks.interaction.respond", risk: "local-write", description: "Respond to one exact backend decision after real human elevation. No approval bypass; a closed/replaced popup or changed decision fails before mutation.",
    inputSchema: { type: "object", additionalProperties: false, required: ["target", "requestId", "generation", "action"], properties: { target: transientTargetSchema,
      requestId: { type: "string", maxLength: 36 }, generation: { type: "integer", minimum: 1 }, action: { type: "string", enum: INTERACTION_ACTIONS } } },
    enabled() { return this._transient.ready() && this.dataReady; }, timeoutMs: 30_000,
    verify(args, _result, { signal }) {
      return this.runTaskOperation(async () => {
        this._transient.assert(args.target, signal);
        const record = await this.rpc("TaskRunnerRpc.getInteraction", { id: args.requestId });
        this._transient.assert(args.target, signal);
        if (!(record?.requestId === args.requestId && record.generation === args.generation + 1 && record.state === "resolved" && record.resolution?.action === args.action))
          throw contractError("VERIFICATION_FAILED", "The decision response was not confirmed by its owning backend");
        return { passed: true, scope: "canonical-decision" };
      });
    }
  }, function (args, { signal }) {
    return this.runTaskOperation(async () => { this.assertInventoryReady(args.target, signal); return this.respondDecision(args, signal); });
  });

  assertInventoryReady(target, signal) {
    this._transient.assert(target, signal);
    if (!this.dataReady) throw contractError("TARGET_NOT_READY", "Background operation inventory is unavailable");
  }

  async runTaskOperation(action) {
    try { this.operationError = null; return await action(); }
    catch (error) { this.showOperationError(error); throw error; }
  }

  readTaskRecord(expected) {
    const matches = this.tasks.filter(task => this.isTaskForCentralRunner(task) && task.id === expected.id);
    if (matches.length > 1) throw contractError("AMBIGUOUS_TARGET", "Background task identity is duplicated");
    assertBackgroundTaskIdentity(matches[0], expected); return matches[0];
  }

  static styles = `
    .ofm-tr-container {
      position: relative;
      display: inline-block;
      user-select: none;
    }
    .ofm-tr-badge-btn {
      background: transparent;
      border: 0;
      border-radius: var(--os-radius-xs);
      color: var(--bs-body-color);
      inline-size: 32px;
      block-size: 32px;
      display: grid;
      place-items: center;
      cursor: pointer;
      position: relative;
    }
    .ofm-tr-badge-btn:hover {
      background: var(--os-hover-bg, rgba(255, 255, 255, 0.08));
    }
    .ofm-tr-badge {
      position: absolute;
      inset-block-start: 2px;
      inset-inline-end: 2px;
      background: var(--os-danger);
      color: var(--os-on-color);
      border-radius: 50%;
      inline-size: 14px;
      block-size: 14px;
      font-size: var(--os-text-xs);
      font-weight: 700;
      display: grid;
      place-items: center;
    }
    
    /* Popover UI */
    .ofm-tr-popover {
      position: absolute;
      inset-block-start: 36px;
      inset-inline-end: 0;
      inline-size: 340px;
      background: color-mix(in srgb, var(--bs-body-bg) 95%, transparent) !important;
      border: 1px solid var(--bs-border-color) !important;
      border-radius: var(--os-radius-sm);
      box-shadow: var(--os-shadow-lg);
      padding: 12px;
      display: flex;
      flex-direction: column;
      gap: 10px;
      z-index: 100;
      backdrop-filter: blur(12px);
    }
    .ofm-tr-popover[hidden] {
      display: none !important;
    }
    .ofm-tr-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      border-block-end: 1px solid var(--bs-border-color);
      padding-block-end: 6px;
    }
    .ofm-tr-title {
      font-size: var(--os-text-xs);
      font-weight: 700;
      text-transform: uppercase;
      color: var(--bs-secondary-color);
    }
    .ofm-tr-clear-btn {
      background: transparent;
      border: 0;
      color: var(--bs-primary);
      font-size: var(--os-text-xs);
      cursor: pointer;
    }
    .ofm-tr-header-actions {
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .ofm-tr-close-btn {
      background: transparent;
      border: 0;
      color: var(--bs-secondary-color, #94a3b8);
      font-size: var(--os-text-sm, 14px);
      inline-size: 24px;
      block-size: 24px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      border-radius: var(--os-radius-xs);
      cursor: pointer;
      line-height: 1;
      padding: 0;
      transition: all var(--os-motion-duration-fast) cubic-bezier(0.4, 0, 0.2, 1);
    }
    .ofm-tr-close-btn:hover {
      background: var(--os-hover-bg, rgba(255, 255, 255, 0.08));
      color: var(--bs-body-color, #ffffff);
    }
    .ofm-tr-close-btn:focus-visible {
      outline: 2px solid var(--bs-primary, #a855f7);
      outline-offset: 1px;
    }
    .ofm-tr-list {
      display: flex;
      flex-direction: column;
      gap: 12px;
      max-block-size: 240px;
      overflow-y: auto;
    }
    
    /* Individual Task Row */
    .ofm-task-row {
      display: flex;
      flex-direction: column;
      gap: 6px;
      padding: 8px;
      background: var(--bs-tertiary-bg, rgba(255, 255, 255, 0.04));
      border-radius: var(--os-radius-sm);
      border: 1px solid var(--bs-border-color-translucent, rgba(255, 255, 255, 0.02));
    }
    .ofm-task-info {
      display: flex;
      justify-content: space-between;
      font-size: var(--os-text-xs);
    }
    .ofm-task-desc {
      color: var(--bs-body-color);
      font-weight: 500;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      max-inline-size: 70%;
    }
    .ofm-task-meta {
      color: var(--bs-secondary-color);
    }
    .ofm-task-progress-bar {
      inline-size: 100%;
      block-size: 6px;
      background: var(--bs-secondary-bg, rgba(255, 255, 255, 0.08));
      border-radius: 3px;
      overflow: hidden;
    }
    .ofm-task-progress-fill {
      block-size: 100%;
      background: var(--bs-primary);
      border-radius: 3px;
      transition: inline-size var(--os-motion-duration-slow) var(--os-motion-easing-standard);
    }
    .ofm-task-progress-fill[data-running="true"] {
      background: linear-gradient(90deg, var(--bs-primary) 0%, color-mix(in srgb, var(--bs-primary) 60%, var(--os-on-color)) 50%, var(--bs-primary) 100%);
      background-size: 200% 100%;
      animation: ofm-shimmer 1.4s infinite linear;
    }
    @keyframes ofm-shimmer {
      0%   { background-position: 200% 0; }
      100% { background-position: -200% 0; }
    }
    .ofm-task-btn {
      background: transparent;
      border: 0;
      color: var(--bs-secondary-color);
      cursor: pointer;
      font-size: var(--os-text-xs);
      padding: 2px 6px;
      border-radius: var(--os-button-radius);
    }
    .ofm-task-btn:hover {
      background: var(--os-hover-bg, rgba(255, 255, 255, 0.08));
      color: var(--bs-body-color);
    }
    .ofm-task-controls {
      display: flex;
      justify-content: flex-end;
      gap: 6px;
    }
    .ofm-task-status-badge {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      font-size: calc(var(--os-text-base) * 0.714);
      padding: 2px 6px;
      border-radius: var(--os-radius-lg);
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.04em;
    }
    .ofm-task-status-badge[data-status="running"]   { background: color-mix(in srgb, var(--os-accent) 18%, transparent); color: var(--os-accent, #a855f7); }
    .ofm-task-status-badge[data-status="completed"],
    .ofm-task-status-badge[data-status="done"]      { background: color-mix(in srgb, var(--os-success) 15%, transparent); color: var(--os-success); }
    .ofm-task-status-badge[data-status="failed"],
    .ofm-task-status-badge[data-status="error"]     { background: color-mix(in srgb, var(--os-danger) 15%, transparent); color: var(--os-danger); }
    .ofm-task-status-badge[data-status="cancelled"] { background: rgba(148,163,184,0.15); color: var(--os-text-muted); }
    .ofm-task-status-badge[data-status="paused"]    { background: color-mix(in srgb, var(--os-warning) 15%, transparent); color: var(--os-warning); }
    .ofm-task-row:hover {
      background: var(--bs-secondary-bg, rgba(255, 255, 255, 0.06));
      border-color: var(--bs-border-color, rgba(255, 255, 255, 0.06));
    }
    .ofm-tr-empty {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 10px;
      padding: 28px 16px;
      color: var(--bs-secondary-color);
      text-align: center;
    }
    .ofm-tr-empty-icon { font-size: 2.2rem; opacity: 0.4; }
    .ofm-tr-empty-text { font-size: var(--os-text-xs); }
    @keyframes pulse-accent {
      0% {
        box-shadow: 0 0 0 0 rgba(138, 43, 226, 0.4);
        background: transparent;
      }
      50% {
        box-shadow: 0 0 8px 2px rgba(138, 43, 226, 0.7);
        background: rgba(138, 43, 226, 0.15);
        color: var(--bs-primary);
      }
      100% {
        box-shadow: 0 0 0 0 transparent;
        background: transparent;
      }
    }
    .ofm-tr-badge-btn[data-active="true"] {
      animation: pulse-accent 2s infinite ease-in-out;
      border-radius: 50%;
    }
    .ofm-tr-container[data-popover-only="true"] {
      display: flex;
      flex-direction: column;
      inline-size: 100%;
      block-size: 100%;
    }
    .ofm-tr-popover-inline {
      display: flex;
      flex-direction: column;
      gap: 12px;
      inline-size: 100%;
      block-size: 100%;
      box-sizing: border-box;
    }
  `;

  constructor(config) {
    super(config);
    this.app = config.app;
    this.container = null;
    this.tasks = [];
    this.interactions = [];
    this.open = config.popoverOnly === true;
    this.active = false;
    this.dataReady = false;
    this.loading = false;
    this.loadError = null;
    this.operationError = null;
    this.history = { targets: [], revision: null };
    this._refreshEpoch = 0;
    
    this.applyStyles("TaskRunnerOverlay-style", this.constructor.styles);
  }

  async initialize() {
    await super.initialize();
    this.element = this.container = this.el("div", "ofm-tr-container");
    if (this.config?.popoverOnly) {
      this.container.setAttribute("data-popover-only", "true");
    }
    this.render();

    this.setupSocketListeners();
    if (!this.config?.popoverOnly) {
      // The managed transient host owns Escape; do not dispatch a second close.
      this._onEscape = e => { if (e.key === "Escape" && this.active && this.open) void this.dismiss().catch(error => this.showOperationError(error)); };
      document.addEventListener("keydown", this._onEscape);
      this._onOutside = e => { if (this.active && this.open && !this.container.contains(e.target)) void this.dismiss().catch(error => this.showOperationError(error)); };
      document.addEventListener("pointerdown", this._onOutside);
      this.active = true;
      await this.refreshData();
    }
  }

  setupSocketListeners() {
    const socket = this.socket;
    if (!socket || this._socketBound) return;
    this._socket = socket;
    this._onInventoryEvent = () => this.queueRefresh();
    for (const event of ["task-list-updated", "task-progress", "root-interactions-changed"]) socket.on(event, this._onInventoryEvent);
    this._socketBound = true;
  }

  queueRefresh() {
    if (!this.active) return;
    if (this._refreshFlight || this._eventRefreshTimer) { this._eventRefreshDirty = true; return; }
    this._eventRefreshTimer = setTimeout(() => {
      this._eventRefreshTimer = null;
      this._eventRefreshDirty = false;
      void this.refreshData();
    }, 120);
  }

  async refreshData({ strict = false, fresh = false } = {}) {
    if (this._refreshFlight?.epoch === this._refreshEpoch) {
      if (!fresh) { try { return await this._refreshFlight.promise; } catch (error) { if (strict) throw error; return false; } }
      try { await this._refreshFlight.promise; } catch { /* A fresh canonical read may recover a failed one. */ }
    }
    if (!this.active) {
      if (strict) throw contractError("TARGET_NOT_READY", "Background Operations is inactive");
      return false;
    }
    const epoch = this._refreshEpoch;
    const target = this.config.readTransientTarget?.() || null;
    const stillCurrent = () => this.active && epoch === this._refreshEpoch && JSON.stringify(target) === JSON.stringify(this.config.readTransientTarget?.() || null);
    this.loading = true;
    this.applicationContract?.notify("desktop.tasks.state");
    const flight = { epoch };
    flight.promise = (async () => {
      try {
        const [tasks, interactions] = await Promise.all([this.rpc("TaskRunnerRpc.listTasks", { strict: true }), this.rpc("TaskRunnerRpc.listInteractions", {})]);
        validateBackgroundTasks(tasks);
        if (!Array.isArray(interactions) || interactions.some(record => !record || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(record.requestId) || !Number.isSafeInteger(record.generation) || record.generation < 1 || record.state !== "pending" || !Array.isArray(record.actions) || !record.actions.length || record.actions.length > 8 || new Set(record.actions).size !== record.actions.length || record.actions.some(action => !INTERACTION_ACTIONS.includes(action))))
          throw contractError("STATE_UNAVAILABLE", "Decision inventory is malformed");
        if (new Set(interactions.map(record => record.requestId)).size !== interactions.length) throw contractError("AMBIGUOUS_TARGET", "Decision identities are duplicated");
        const history = await backgroundHistorySnapshot(tasks.filter(task => this.isTaskForCentralRunner(task)));
        if (!stillCurrent()) throw contractError("STALE_TARGET", "Background Operations changed during refresh");
        this.tasks = tasks; this.interactions = interactions; this.history = history;
        this.loadError = null; this.dataReady = true;
        return true;
      } catch (error) {
        if (stillCurrent()) { this.loadError = error; this.dataReady = false; }
        throw error;
      } finally {
        if (this._refreshFlight === flight) this._refreshFlight = null;
        if (stillCurrent()) { this.loading = false; this.render(); this.applicationContract?.notify("desktop.tasks.state"); }
        if (this.active && this._eventRefreshDirty) { this._eventRefreshDirty = false; this.queueRefresh(); }
      }
    })();
    this._refreshFlight = flight;
    try { return await flight.promise; } catch (error) { if (strict) throw error; return false; }
  }

  showOperationError(error) {
    this.operationError = error;
    this.render();
    this.applicationContract?.notify("desktop.tasks.state");
  }

  async dismiss() {
    const expected = this.config.readTransientTarget?.();
    if (!expected) throw contractError("TARGET_NOT_READY", "No exact Tasks popup to dismiss");
    if (typeof this.config?.requestClose === "function") {
      return this.config.requestClose(expected);
    }
    return this.rpc("DesktopWindowRpc.closeTransientSurface", { expected, reason: "dismissed" });
  }

  async respondDecision(input, signal) {
    const guard = createTransientTargetGuard(this, () => this.element, "Background Operations");
    guard.assert(input.target, signal);
    const before = await this.rpc("TaskRunnerRpc.getInteraction", { id: input.requestId });
    decisionRecord(before, input);
    guard.assert(input.target, signal);
    const app = { id: "org.appmage.Settings", name: this.t("System Settings") };
    const elevationToken = await this.requestElevationForApp(app, ["interaction.respond"]);
    if (!elevationToken) throw contractError("APPROVAL_CANCELLED", "Decision approval was cancelled");
    let failure;
    try {
      guard.assert(input.target, signal);
      decisionRecord(await this.rpc("TaskRunnerRpc.getInteraction", { id: input.requestId }), input);
      guard.assert(input.target, signal);
      await this.rpc("TaskRunnerRpc.respondInteraction", { id: input.requestId, generation: input.generation, action: input.action }, { elevationToken });
      guard.assert(input.target, signal);
      return { requestId: input.requestId, action: input.action };
    } catch (error) {
      failure = error; throw error;
    } finally {
      try { await this.rpc("OSElevationRpc.revokeElevationToken", { elevationToken }, { elevationToken }); }
      catch { if (!failure) throw contractError("REVOCATION_FAILED", "Decision was dispatched but its approval revocation was not confirmed"); }
    }
  }

  commandButton(className, label, commandId, input, { disabled = false } = {}) {
    const button = this.button(className, this.escapeHtml(label));
    if (this.applicationContract) this.bindCommand(button, { commandId, input: () => ({ target: this.config.readTransientTarget?.(), ...input() }) });
    else button.disabled = true;
    if (disabled) button.disabled = true;
    return button;
  }

  renderInteraction(interaction) {
    const row = this.el("div", "ofm-task-row");
    row.dataset.interaction = "true";
    const titles = { security: this.t("Security action required"), storage: this.t("Storage action required"), disk: this.t("Disk action required"), firewall: this.t("Network action required"), sync: this.t("Sync action required") };
    const top = this.el("div", "ofm-task-info");
    top.append(this.el("span", "ofm-task-desc", titles[interaction.origin] || this.t("Action required")), this.el("span", "ofm-task-status-badge", this.t("Decision")));
    row.append(top);
    const detail = interaction.parameters?.displayPath || interaction.parameters?.path || interaction.messageToken;
    if (detail) row.append(this.el("div", "ofm-task-message", detail));
    const controls = this.el("div", "ofm-task-controls");
    const labels = { quarantine: this.t("Quarantine"), delete: this.t("Delete"), "keep-blocked": this.t("Keep blocked"), "ignore-once": this.t("Ignore once"), cancel: this.t("Cancel"), confirm: this.t("Confirm"), retry: this.t("Retry"), reauthenticate: this.t("Sign in") };
    for (const action of interaction.actions || []) controls.append(this.commandButton("ofm-task-btn", labels[action] || action, "desktop.tasks.interaction.respond", () => ({ requestId: interaction.requestId, generation: interaction.generation, action })));
    row.append(controls);
    return row;
  }

  activate() {
    this._refreshEpoch++;
    this.active = true;
    this.open = true;
    this.dataReady = false;
    this.loadError = null;
    this.operationError = null;
    this.setupSocketListeners();
    this.render();
    void this.refreshData();
  }

  deactivate() {
    this.active = false;
    this.open = false;
    this.dataReady = false;
    this.loading = false;
    this._refreshEpoch++;
    clearTimeout(this._eventRefreshTimer); this._eventRefreshTimer = null;
    this._eventRefreshDirty = false;
    this.applicationContract?.notify("desktop.tasks.state");
  }

  togglePopover() {
    if (this.config.popoverOnly) {
      return;
    }
    overlayBus().setOpenMenu("tasks");
    // In panel-button mode, trigger the system overlay via RPC
    this.rpc("DesktopWindowRpc.openTransientSurface", {
      component: "tasks", lane: "interactive", source: { coordinateSpace: "screen" },
      anchor: { x: 0, y: 0, width: 0, height: 0 }, placement: "center",
      behavior: { keyboard: "exclusive", dismissOnEscape: true, dismissOnOutsideClick: true, dismissOnFocusLoss: true, toggle: true }, props: {}
    }).catch(() => {});
  }

  isTaskForCentralRunner(task) {
    if (!task) return false;
    return (!task.channel || task.channel === "tasks") && !task.hiddenFromTaskRunner;
  }

  _renderEmptyState() {
    const empty = this.el("div", "ofm-tr-empty");
    const message = !this.dataReady ? this.loading ? "Loading background operations" : "Background operations unavailable" : "No active operations";
    empty.append(this.el("i", `bi ${this.dataReady ? "bi-check2-circle" : "bi-exclamation-circle"} ofm-tr-empty-icon`), this.el("span", "ofm-tr-empty-text", this.t(message)));
    return empty;
  }

  renderStatus(popover) {
    if (!this.loadError && !this.operationError) return;
    const status = this.el("div", "ofm-tr-error", this.t(this.loadError ? "Background operations unavailable" : "Operation was not verified"));
    status.setAttribute("role", "alert");
    popover.append(status);
  }

  clearHistoryButton() {
    return this.commandButton("ofm-tr-clear-btn", this.t("Clear History"), "desktop.tasks.history.clear", () => ({ revision: this.history.revision }));
  }

  closeButton() {
    const button = this.button("ofm-tr-close-btn", '<i class="bi bi-x-lg"></i>');
    button.addEventListener("click", () => { void this.dismiss().catch(error => this.showOperationError(error)); });
    button.setAttribute("aria-label", this.t("Close")); button.setAttribute("title", this.t("Close"));
    return button;
  }

  onLanguageChanged() {
    this.render();
  }

  render() {
    if (!this.container) {
      this.element = this.container = this.el("div", "ofm-tr-container");
      if (this.config?.popoverOnly) {
        this.container.setAttribute("data-popover-only", "true");
      }
    }
    const oldList = this.container.querySelector(".ofm-tr-list");
    const scrollTop = oldList ? oldList.scrollTop : 0;

    this.releaseCommandBindings(this.container);
    this.container.replaceChildren();

    if (this.config?.popoverOnly) {
      // Direct popover rendering, no badge button, always visible
      const popover = this.el("div", "ofm-tr-popover-inline");
      popover.hidden = !this.open;

      // Header
      const header = this.el("div", "ofm-tr-header");
      const title = this.el("div", "ofm-tr-title", this.t("Background Operations"));
      const actions = this.el("div", "ofm-tr-header-actions");

      const clearBtn = this.clearHistoryButton();
      const closeBtn = this.closeButton();

      actions.append(this.commandButton("ofm-task-btn", this.t("Refresh"), "desktop.tasks.refresh", () => ({})), clearBtn, closeBtn);
      header.append(title, actions);
      popover.appendChild(header);
      this.renderStatus(popover);

      // Task List
      const list = this.el("div", "ofm-tr-list");
      list.style.flex = "1";
      list.style.overflowY = "auto";
      list.style.maxBlockSize = "none";
      if (this.dataReady) for(const interaction of this.interactions)list.appendChild(this.renderInteraction(interaction));
      const visibleTasks = this.dataReady ? this.tasks.filter(t => this.isTaskForCentralRunner(t)) : [];
      if (!this.dataReady || visibleTasks.length === 0 && this.interactions.length===0) {
        list.appendChild(this._renderEmptyState());
      } else {
        const sortedTasks = [...visibleTasks].sort((a, b) => (b.startTime || 0) - (a.startTime || 0));
        for (const task of sortedTasks) {
          list.appendChild(this.renderTaskRow(task));
        }
      }
      popover.appendChild(list);
      this.container.appendChild(popover);
      
      const newList = this.container.querySelector(".ofm-tr-list");
      if (newList) newList.scrollTop = scrollTop;
      this.element = this.container;
      return this.element;
    }

    const activeTasks = this.tasks.filter(t => t.status === "running" || t.status === "paused");
    const attentionCount=this.interactions.length;
    
    // Badge Button
    const btn = this.button("ofm-tr-badge-btn", '<i class="bi bi-clock-history"></i>', () => this.togglePopover());
    btn.setAttribute("data-action", "tasks");
    btn.setAttribute("data-active", String(activeTasks.length > 0||attentionCount>0));
    if (activeTasks.length > 0||attentionCount>0) {
      const badge = this.el("span", "ofm-tr-badge", String(activeTasks.length+attentionCount));
      btn.appendChild(badge);
    }
    this.container.appendChild(btn);

    // Popover
    const popover = this.el("div", "ofm-tr-popover");
    popover.hidden = !this.open;
    
    // Header
    const header = this.el("div", "ofm-tr-header");
    const title = this.el("div", "ofm-tr-title", this.t("Background Operations"));
    const actions = this.el("div", "ofm-tr-header-actions");

    const clearBtn = this.clearHistoryButton();
    const closeBtn = this.closeButton();

    actions.append(this.commandButton("ofm-task-btn", this.t("Refresh"), "desktop.tasks.refresh", () => ({})), clearBtn, closeBtn);
    header.append(title, actions);
    popover.appendChild(header);
    this.renderStatus(popover);

    // Task List
    const list = this.el("div", "ofm-tr-list");
    if (this.dataReady) for(const interaction of this.interactions)list.appendChild(this.renderInteraction(interaction));
    const visibleTasks = this.dataReady ? this.tasks.filter(t => this.isTaskForCentralRunner(t)) : [];
    if (!this.dataReady || visibleTasks.length === 0 && this.interactions.length===0) {
      list.appendChild(this._renderEmptyState());
    } else {
      const sortedTasks = [...visibleTasks].sort((a, b) => (b.startTime || 0) - (a.startTime || 0));
      for (const task of sortedTasks) {
        list.appendChild(this.renderTaskRow(task));
      }
    }
    popover.appendChild(list);
    
    this.container.appendChild(popover);
    
    const newList = this.container.querySelector(".ofm-tr-list");
    if (newList) newList.scrollTop = scrollTop;
    return this.container;
  }

  renderTaskRow(task) {
    const row = this.el("div", "ofm-task-row");
    row.dataset.taskId = task.id;
    const progress = Number.isFinite(task.progress) ? Math.max(0, Math.min(100, task.progress)) : task.status === "completed" ? 100 : 0;

    const top = this.el("div", "ofm-task-info");
    const desc = this.el("span", "ofm-task-desc", task.description || task.title ? { name: task.description || task.title } : this.t("Task"));
    const rightInfo = this.el("div", "ofm-task-right-info");
    rightInfo.style.display = "flex";
    rightInfo.style.alignItems = "center";
    rightInfo.style.gap = "6px";

    const indeterminate = task.status === "running" && task.metadata?.indeterminate;
    if (!indeterminate && task.progress !== undefined && task.progress !== null && task.status === "running") {
      const pct = this.el("span", "ofm-task-pct", `${Math.round(progress)}%`);
      pct.style.fontSize = "var(--os-text-2xs)";
      pct.style.fontWeight = "700";
      pct.style.color = "var(--bs-primary, #a855f7)";
      rightInfo.appendChild(pct);
    }

    const statusBadge = this.el("span", "ofm-task-status-badge");
    statusBadge.dataset.status = task.status || "running";
    statusBadge.textContent = task.status || "running";
    rightInfo.appendChild(statusBadge);

    top.append(desc, rightInfo);
    row.appendChild(top);

    if (task.message && task.message !== task.description && task.message !== task.title) {
      const msg = this.el("div", "ofm-task-message");
      msg.style.fontSize = "var(--os-text-2xs)";
      msg.style.color = task.status === "failed" ? "#ef4444" : "var(--bs-secondary-color)";
      msg.style.marginTop = "2px";
      msg.textContent = this.t(task.message);
      row.appendChild(msg);
    }

    if ((task.status === "running" || task.status === "pending") && (task.speed || task.eta)) {
      const meta = this.el("span", "ofm-task-meta");
      meta.textContent = [task.speed, task.eta ? `ETA: ${task.eta}` : ""].filter(Boolean).join(" · ");
      row.appendChild(meta);
    }

    // Progress bar
    const bar = this.el("div", "ofm-task-progress-bar");
    const fill = this.el("div", "ofm-task-progress-fill");
    fill.style.inlineSize = indeterminate ? "100%" : `${progress}%`;
    if (task.status === "completed") fill.style.background = "#22c55e";
    else if (task.status === "failed") fill.style.background = "#ef4444";
    fill.setAttribute("data-running", String(task.status === "running"));
    bar.appendChild(fill);
    row.appendChild(bar);

    // Task controls
    const controls = this.el("div", "ofm-task-controls");
    const labels = { pause: '<i class="bi bi-pause-fill"></i>', resume: '<i class="bi bi-play-fill"></i>', cancel: '<i class="bi bi-x-circle-fill"></i> ' + this.t("Cancel"), remove: '<i class="bi bi-trash3"></i> ' + this.t("Remove") };
    for (const operation of ["pause", "resume", "cancel", "remove"]) if (taskControlAvailable(task, operation)) {
      const button = this.commandButton(`ofm-task-btn${operation === "cancel" ? " text-danger" : ""}`, labels[operation], "desktop.tasks.job.control", () => ({ job: backgroundTaskIdentity(task), operation }));
      button.setAttribute("aria-label", this.t({ pause: "Pause", resume: "Resume", cancel: "Cancel", remove: "Remove" }[operation]));
      controls.append(button);
    }
    if (controls.childElementCount > 0) row.appendChild(controls);

    row.style.cursor = "pointer";
    row.onclick = (e) => {
      if (e.target.closest(".ofm-task-controls") || e.target.closest("button")) return;
      if (task.appId) void this.rpc("DesktopAppRegistryRpc.launchApp", { id: task.appId }).then(() => this.dismiss()).catch(error => this.showOperationError(error));
    };

    return row;
  }

  async renderElement() {
    return this.container;
  }

  destroy() {
    this.deactivate();
    this.releaseCommandBindings();
    if (this._socketBound) for (const event of ["task-list-updated", "task-progress", "root-interactions-changed"]) this._socket.off(event, this._onInventoryEvent);
    this._socketBound = false;
    if (this._onEscape) document.removeEventListener("keydown", this._onEscape);
    if (this._onOutside) document.removeEventListener("pointerdown", this._onOutside);
    super.destroy();
  }
}
