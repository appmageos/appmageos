import fs from "fs";
import { execFile } from "child_process";
import { promisify } from "util";
import { AgentMonitor } from "./AgentMonitor.js";
import { isOneTime, countdownLabel } from "./Countdowns.js";
import { wakesIn } from "../permissions/OtherConversation.js";

const execFileAsync = promisify(execFile);
const SWEEP_INTERVAL_MS = 5000;

/**
 * Fires agent-created triggers by running a normal converse() turn on the target
 * thread (or a fresh one if none was given) -- converse() already persists the
 * result, bumps the unread badge, and broadcasts agent:turn-outcome live over the
 * same socket the chat UI listens on, so firing a trigger needs nothing beyond that
 * plus a desktop notification (nobody is necessarily watching a thread that just
 * woke itself up, unlike a message the user just sent and is waiting on).
 *
 * Four trigger types, each an independent watcher -- schedule and event are the
 * solid core (schedule is a plain due-time sweep; event reuses the same appServer.io
 * bus VoipService/etc. already broadcast on, so it's just another listener). file and
 * process are basic v1s: fs.watch() for file changes, and a liveness poll (signal-0
 * for a known pid, `pgrep -f` for a command-name match) for process exit -- neither
 * needs anything from the PTY/shell-session machinery, they're standalone.
 */
export class AgentTriggerRunner {
  /**
   * @param {object} options
   * @param {(fn: Function) => any} [options.runAsOwner] runs a firing as the session's owner
   *   (the runner starts with the session, before any request context exists)
   * @param {(trigger) => Promise<object>} [options.spawnSource] starts a monitor's source
   */
  constructor({ appServer, agentService, store, log, runAsOwner = (fn) => fn(), spawnSource = null, onChange = null }) {
    this.appServer = appServer;
    this.agentService = agentService;
    this.store = store;
    this.log = log;
    this.runAsOwner = runAsOwner;
    this.spawnSource = spawnSource;
    // Told when a timer goes off, so the panel's countdown ends (AIAgentService).
    this.onChange = onChange;
    this._monitors = new Map(); // triggerId -> AgentMonitor
    this._fileWatchers = new Map(); // triggerId -> fs.FSWatcher
    this._eventListeners = new Map(); // eventName -> handler
    this._inFlight = new Set(); // triggerId, re-entrancy guard across independent watchers
    this._sweepTimer = null;
  }

  start() {
    this.resync().catch((err) => this.log.warn(`Trigger resync failed: ${err.message}`));
    this._sweepTimer = setInterval(() => {
      this._sweep().catch((err) => this.log.warn(`Trigger sweep failed: ${err.message}`));
    }, SWEEP_INTERVAL_MS);
    this._sweepTimer.unref?.();
  }

  /** Brings watchers, listeners and monitors in line with the stored triggers. */
  async resync() {
    await this._resyncFileWatchers();
    await this._resyncEventListeners();
    await this._resyncMonitors();
    this._sweepWhenDue(await this.store.list());
  }

  async _resyncMonitors() {
    const wanted = new Map((await this.store.list()).filter((t) => t.enabled && t.type === "monitor").map((t) => [t.id, t]));
    for (const [id, monitor] of this._monitors) {
      if (!wanted.has(id)) { this._monitors.delete(id); await monitor.stop(); }
    }
    if (!this.spawnSource) return;
    for (const [id, trigger] of wanted) {
      if (this._monitors.has(id)) continue;
      const monitor = new AgentMonitor({
        trigger,
        spawnSource: (t) => this.runAsOwner(() => this.spawnSource(t)),
        onMatch: (text, info) => this._fire(id, `Monitor match. ${text}`, { kind: "monitor", coalesceKey: `monitor:${id}`, count: info.count }),
        onEnd: async (text) => {
          this._monitors.delete(id);
          await this.store.update(id, { enabled: false, endedAt: new Date().toISOString(), endReason: text });
          await this._fire(id, text, { kind: "monitor", force: true });
        },
      }, this.appServer);
      this._monitors.set(id, monitor);
      try {
        await monitor.start();
      } catch (err) {
        // The source couldn't start (sandbox unavailable, refused by the profile): the trigger is
        // disabled with the reason, so `list` shows why instead of retrying every sweep.
        this._monitors.delete(id);
        this.log.warn(`Monitor ${id} could not start: ${err.message}`);
        await this.store.update(id, { enabled: false, endedAt: new Date().toISOString(), endReason: `Could not start: ${err.message}` });
      }
    }
  }

  stop() {
    for (const monitor of this._monitors.values()) monitor.stop().catch(() => {});
    this._monitors.clear();
    if (this._sweepTimer) clearInterval(this._sweepTimer);
    this._sweepTimer = null;
    clearTimeout(this._dueTimer);
    for (const watcher of this._fileWatchers.values()) watcher.close();
    this._fileWatchers.clear();
    for (const [eventName, handler] of this._eventListeners) this.appServer.io?.off?.(eventName, handler);
    this._eventListeners.clear();
  }

  async _resyncFileWatchers() {
    const active = new Set();
    const allTriggers = await this.store.list();
    for (const trigger of allTriggers) {
      if (!trigger.enabled || trigger.type !== "file") continue;
      active.add(trigger.id);
      if (this._fileWatchers.has(trigger.id)) continue;
      try {
        const watcher = fs.watch(trigger.config.path, { persistent: false }, (eventType) => {
          if (trigger.config.event && trigger.config.event !== "any" && trigger.config.event !== eventType) return;
          this._fire(trigger.id, `File event '${eventType}' on ${trigger.config.path}`).catch(() => {});
        });
        this._fileWatchers.set(trigger.id, watcher);
      } catch (err) {
        this.log.warn(`Unable to watch ${trigger.config.path} for trigger ${trigger.id}: ${err.message}`);
      }
    }
    for (const [id, watcher] of this._fileWatchers) {
      if (!active.has(id)) {
        watcher.close();
        this._fileWatchers.delete(id);
      }
    }
  }

  async _resyncEventListeners() {
    const allTriggers = await this.store.list();
    const needed = new Set(allTriggers.filter((t) => t.enabled && t.type === "event").map((t) => t.config.eventName));
    for (const eventName of needed) {
      if (this._eventListeners.has(eventName)) continue;
      const handler = (payload) => this._handleEventFire(eventName, payload).catch(() => {});
      this.appServer.io?.on?.(eventName, handler);
      this._eventListeners.set(eventName, handler);
    }
    for (const [eventName, handler] of this._eventListeners) {
      if (!needed.has(eventName)) {
        this.appServer.io?.off?.(eventName, handler);
        this._eventListeners.delete(eventName);
      }
    }
  }

  async _handleEventFire(eventName, payload) {
    const allTriggers = await this.store.list();
    for (const trigger of allTriggers) {
      if (!trigger.enabled || trigger.type !== "event" || trigger.config.eventName !== eventName) continue;
      if (trigger.config.matchField && trigger.config.matchValue !== undefined) {
        const actual = String(trigger.config.matchField).split(".").reduce((o, k) => o?.[k], payload);
        if (String(actual) !== String(trigger.config.matchValue)) continue;
      }
      await this._fire(trigger.id, `System event '${eventName}' fired: ${JSON.stringify(payload ?? {}).slice(0, 300)}`);
    }
  }

  /** One pass at a time: two together could let a due timer go off twice. */
  _sweep() {
    return this._sweeping ||= this._sweepOnce().finally(() => { this._sweeping = null; });
  }

  /** A person's timer goes off on its second, not at the next regular pass. */
  _sweepWhenDue(triggers) {
    clearTimeout(this._dueTimer);
    const next = Math.min(...triggers.filter((t) => t.enabled && t.config?.alertOnly).map((t) => Date.parse(t.config.atISO) - Date.now()).filter((ms) => ms > 0));
    if (!this._sweepTimer || !(next <= SWEEP_INTERVAL_MS)) return;
    this._dueTimer = setTimeout(() => this._sweep().catch((err) => this.log.warn(`Trigger sweep failed: ${err.message}`)), next + 5);
    this._dueTimer.unref?.();
  }

  async _sweepOnce() {
    await this.resync();
    const now = Date.now();
    const allTriggers = await this.store.list();
    for (const trigger of allTriggers) {
      if (!trigger.enabled) continue;
      if (trigger.type === "schedule") {
        const dueAt = new Date(trigger.config.atISO).getTime();
        if (!Number.isFinite(dueAt) || dueAt > now) continue;
        await this._fire(trigger.id, `Scheduled wake-up (was due ${trigger.config.atISO})`);
        if (trigger.config.alertOnly) {
          await this.store.remove(trigger.id); // done: nothing to look back at
        } else if (trigger.config.repeatEveryMs) {
          await this.store.update(trigger.id, { config: { ...trigger.config, atISO: new Date(now + trigger.config.repeatEveryMs).toISOString() } });
        } else {
          await this.store.update(trigger.id, { enabled: false });
        }
        if (isOneTime(trigger)) Promise.resolve(this.onChange?.({ finished: { id: trigger.id, label: countdownLabel(trigger) } })).catch(() => {});
      } else if (trigger.type === "process") {
        if (await this._isProcessAlive(trigger.config)) continue;
        await this._fire(trigger.id, `Process ${trigger.config.pid || trigger.config.commandMatch} is no longer running`);
        await this.store.update(trigger.id, { enabled: false });
      }
    }
    this._sweepWhenDue(allTriggers);
  }

  async _isProcessAlive(config) {
    if (config.pid) {
      try {
        process.kill(config.pid, 0);
        return true;
      } catch {
        return false;
      }
    }
    if (config.commandMatch) {
      try {
        const { stdout } = await execFileAsync("pgrep", ["-f", config.commandMatch]);
        return stdout.trim().length > 0;
      } catch {
        return false; // pgrep exits non-zero (throws) when nothing matches
      }
    }
    return true; // nothing to check against -- never fires rather than firing wrongly
  }

  /**
   * Queues the wake-up on the target thread (the run queue: one turn at a time, behind
   * anything the user sends) and returns once it is queued; the turn itself runs later.
   * Runs as the session's owner, so it works with nobody using the Assistant.
   */
  async _fire(triggerId, reasonText, { kind = "trigger", coalesceKey = `trigger:${triggerId}`, force = false } = {}) {
    // A burst (file events, monitor matches) merges into one waiting item on the thread's
    // queue (coalesceKey); this guard only covers the store update below.
    if (this._inFlight.has(triggerId) && !force) return;
    this._inFlight.add(triggerId);
    const trigger = await this.store.get(triggerId);
    if (!trigger || (!trigger.enabled && !force)) {
      this._inFlight.delete(triggerId);
      return;
    }
    try {
      await this.store.update(triggerId, { lastFiredAt: new Date().toISOString(), fireCount: (trigger.fireCount || 0) + 1 });
      // A timer a person set on the desktop only alerts them: no Assistant turn, so it needs no model and no connection.
      if (!trigger.config?.alertOnly) {
        // One saved before for another conversation runs in a new one.
        const here = wakesIn(trigger);
        const targetThreadId = here || `trigger-${trigger.id}-${Date.now()}`;
        if (trigger.ownConversation) { // its conversation was deleted: a new one starts here, with its name
          await this.runAsOwner(() => this.agentService.renameThread(targetThreadId, countdownLabel(trigger)));
          await this.store.update(triggerId, { ownConversation: false });
        }
        const instruction = `[TRIGGER FIRED] ${reasonText}\n\nYour instruction for this wake-up: "${trigger.instruction}"`;
        const queued = this.runAsOwner(async () => {
          if (!here && trigger.createdByThreadId) await this.agentService.inheritPermissions(targetThreadId, trigger.createdByThreadId, { unattended: true });
          return this.agentService.converse(targetThreadId, instruction, { wakeKind: kind, wakeInstruction: String(trigger.instruction ?? ""), setUpWords: String(trigger.setUpWords ?? ""), coalesceKey });
        });
        Promise.resolve(queued).catch((err) => this.log.warn(`Trigger ${triggerId} turn failed: ${err.message}`));
      }
      const notifications = await this.runAsOwner(() => this.appServer.getService("OSNotificationService")).catch(() => null);
      // A timer or reminder going off is an alert the person hears and sees until they
      // dismiss it, not a note that the Assistant woke up.
      await notifications?.addNotification(isOneTime(trigger) ? {
        title: "Time's up",
        text: countdownLabel(trigger),
        appName: "Clock",
        // A desktop timer isn't the Assistant's: with its window in front the alert would not pop up.
        appId: trigger.config?.alertOnly ? null : "org.appmage.Agent",
        category: "timer",
        urgency: "critical",
        persistent: true,
      } : {
        title: "Assistant woke up",
        text: trigger.instruction.slice(0, 180),
        appName: "Assistant",
        appId: "org.appmage.Agent",
        category: "agent-trigger",
      });
    } catch (err) {
      this.log.warn(`Trigger ${triggerId} fire failed: ${err.message}`);
    } finally {
      this._inFlight.delete(triggerId);
    }
  }
}
