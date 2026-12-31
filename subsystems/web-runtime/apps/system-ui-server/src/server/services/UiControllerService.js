import fs from "fs";
import { randomUUID } from "crypto";
import { BaseService } from "../../../../user-session-server/src/runtime-kit/index.js";
import { currentActor, humanOnlyError } from "../helpers/agent-actor.js";
import { personsYes } from "../helpers/persons-yes.js";
import { NEEDS_YES } from "../../core/asks-person.js";
import { agentStepEnded, agentTakes, forgetWindow } from "../helpers/page-driver.js";
import { agentThread } from "../helpers/whose-words.js";

// Operations that only look: they start no task of an agent's in the window.
const LOOKS = new Set(["app.state.read", "app.events.read"]);
const LOOKING_STEPS = new Set(["wait", "inspect"]);
/** What an approval that an agent asks for covers: its conversation, else this one operation. */
const taskOf = (actor, requestId) => { const thread = agentThread(); return thread ? `${actor}:${thread}` : requestId; };

export default class UiControllerService extends BaseService {
  static SEALED_APPS = new Set(["org.appmage.Wallet"]);
  constructor(appServer, config = {}) {
    super(appServer, config);
    this.clients = new Map();
    this.externalTargets = new Map();
    this.generations = new Map();
    this.pending = new Map();
    setTimeout(() => this.setup(), 100);
  }

  rawAutomationEnabled() {
    return fs.existsSync("/usr/lib/appmage/development-mode");
  }

  setup() {
    // Registration, exact-target discovery and semantic execution are OS
    // capabilities in installed images. Only selector/eval batches retain
    // the development-mode gate.
    if (this._setup) return;
    if (!this.appServer?.io) {
      setTimeout(() => this.setup(), 1000);
      return;
    }
    this._setup = true;
    this.appServer.io.on("connection", socket => {
      socket.on("ui-controller:register", payload => this.registerClient(socket, payload));
      socket.on("ui-controller:result", payload => this.receiveResult(socket, payload));
      socket.on("disconnect", () => { this.clients.delete(socket.id); forgetWindow(socket.id); });
    });
  }

  /** A page's answer to a command: only the connection the command was sent to can answer it. */
  receiveResult(socket, payload) {
    const pending = this.pending.get(payload?.requestId);
    if (!pending || (pending.socketId && pending.socketId !== socket?.id)) return false;
    pending.resolve(payload);
    return true;
  }

  /**
   * An installed app's window (its own origin, the app's identity on the transport) registers as
   * itself only: `app:<its id>`, application kind, its one window. Whatever the page claims, it can't
   * be another app, a system surface or the desktop (SHOWCASE-bugs 2026-12-09, app-sdk ui-controller).
   */
  static bindIdentity(socket, payload) {
    const identity = socket?.data || {};
    if (!identity.trust) return payload;
    const appId = String(identity.appId || "");
    if (!appId) return null;
    return { ...payload, surface: `app:${appId}`, appId, surfaceKind: "application", windowInstanceId: `app-${appId}`, installedApp: true, trust: identity.trust };
  }

  registerClient(socket, payload) {
    payload = UiControllerService.bindIdentity(socket, payload);
    const surface = String(payload?.surface || "");
    const controllerInstanceId = String(payload?.controllerInstanceId || payload?.instanceId || "");
    if (!surface || !controllerInstanceId) return null;
    const windowInstanceId = payload?.windowInstanceId ? String(payload.windowInstanceId) : null;
    const key = `${surface}\0${windowInstanceId || ""}`;
    const previous = this.generations.get(key);
    const generation = previous?.controllerInstanceId === controllerInstanceId ? previous.generation : (previous?.generation || 0) + 1;
    this.generations.set(key, { controllerInstanceId, generation });
    const { semantic = {}, ...runtimePayload } = payload || {};
    // Promote semantic fields once. Keeping payload.semantic as well as the
    // normalized top-level fields doubled every discovery response (including
    // large menus) and needlessly consumed an agent's context window.
    const registration = { socket, ...runtimePayload, surface, instanceId: controllerInstanceId, controllerInstanceId, windowInstanceId, generation,
      commands: Array.isArray(semantic.commands) ? semantic.commands : [], controls: Array.isArray(semantic.controls) ? semantic.controls : [],
      tabs: Array.isArray(semantic.tabs) ? semantic.tabs : [], currentTabId: semantic.currentTabId || null,
      menus: semantic.menus && typeof semantic.menus === "object" ? semantic.menus : { revision: 0, entries: [], coverage: "not-detected" },
      selectedRecordId: semantic.selectedRecordId || null, updatedAt: Date.now() };
    this.clients.set(socket.id, registration);
    socket.emit("ui-controller:registered", { controllerInstanceId, generation });
    return registration;
  }

  registerExternalTarget(payload) {
    const surface = String(payload?.surface || "");
    const controllerInstanceId = String(payload?.controllerInstanceId || "");
    if (!surface || !controllerInstanceId) throw this.targetError("INVALID_TARGET", "External UI targets require surface and controllerInstanceId.");
    const windowInstanceId = payload?.windowInstanceId ? String(payload.windowInstanceId) : null;
    const key = `${surface}\0${windowInstanceId || ""}`;
    const previous = this.generations.get(key);
    const generation = previous?.controllerInstanceId === controllerInstanceId ? previous.generation : (previous?.generation || 0) + 1;
    this.generations.set(key, { controllerInstanceId, generation });
    const registration = { ...payload, surface, windowInstanceId, controllerInstanceId, instanceId: controllerInstanceId,
      generation, commands: payload.commands || [], controls: payload.controls || [], tabs: payload.tabs || [],
      menus: payload.menus || { revision: 0, entries: [], coverage: "not-detected" }, external: true, updatedAt: Date.now() };
    this.externalTargets.set(controllerInstanceId, registration);
    return {
      target: registration,
      update: changes => { if (this.externalTargets.get(controllerInstanceId) !== registration) return false; Object.assign(registration, changes, { updatedAt: Date.now() }); return true; },
      unregister: () => { if (this.externalTargets.get(controllerInstanceId) !== registration) return false; this.externalTargets.delete(controllerInstanceId); return true; }
    };
  }

  allTargets() { return [...this.clients.values(), ...this.externalTargets.values()]; }

  publicTarget(item) {
    const { socket: _socket, ...target } = item;
    if (!this.rawAutomationEnabled()) return { ...target, capabilities: ["semantic"], rawAutomation: false };
    return { ...target, rawAutomation: true };
  }

  compactTarget(item, { includeMenus = false } = {}) {
    const target = this.publicTarget(item);
    const menus = target.menus || { revision: 0, coverage: "not-detected", entries: [] };
    return {
      appId: target.appId || null,
      surfaceKind: target.surfaceKind || null,
      windowInstanceId: target.windowInstanceId || null,
      controllerInstanceId: target.controllerInstanceId,
      generation: target.generation,
      surface: target.surface,
      topLevelRoute: target.topLevelRoute || target.path || "",
      currentView: target.currentView || null,
      readinessPhase: target.readinessPhase || "unknown",
      commands: target.commands || [],
      controls: target.controls || [],
      tabs: target.tabs || [],
      currentTabId: target.currentTabId || null,
      selectedRecordId: target.selectedRecordId || null,
      menus: includeMenus ? menus : {
        revision: Number.isInteger(menus.revision) ? menus.revision : 0,
        coverage: menus.coverage || "not-detected",
        entryCount: Array.isArray(menus.entries) ? menus.entries.length : 0
      },
      rawAutomation: target.rawAutomation === true
    };
  }

  describeCompactTarget(query = {}, options = {}) {
    return this.compactTarget(this.resolveTarget(query), options);
  }

  targetError(code, message) {
    const error = new Error(message);
    error.code = code;
    return error;
  }

  resolveTarget(query = {}) {
    const queried = this.allTargets().filter(item =>
      (!query.surface || item.surface === query.surface) &&
      (!query.appId || item.appId === query.appId) &&
      (!query.windowInstanceId || item.windowInstanceId === query.windowInstanceId) &&
      (!query.controllerInstanceId || item.controllerInstanceId === query.controllerInstanceId) &&
      (!query.view || item.currentView === query.view) &&
      (!query.componentInstanceId || [...(item.commands || []), ...(item.controls || [])].some(capability => capability.componentInstanceId === query.componentInstanceId)) &&
      (!query.controlId || item.controls?.some(control => control.id === query.controlId)) &&
      (!query.commandId || item.commands?.some(command => command.id === query.commandId)));
    const matches = queried.filter(item => {
      const key = `${item.surface}\0${item.windowInstanceId || ""}`;
      const current = this.generations.get(key);
      return current?.controllerInstanceId === item.controllerInstanceId && current.generation === item.generation;
    });
    if (matches.length === 0 && queried.length > 0) throw this.targetError("STALE_TARGET", "The matching UI target has been replaced by a newer runtime incarnation.");
    // A disconnected controller is no longer in clients, so the exact-ID
    // filter above cannot find it. If its semantic window is now represented
    // by a newer live incarnation, an exact prior target is stale rather than
    // an unknown application. Do not infer this from a different window.
    if (matches.length === 0 && query.surface && query.windowInstanceId && query.controllerInstanceId && query.generation !== undefined) {
      const replacements = this.allTargets().filter(item =>
        (!query.surface || item.surface === query.surface) &&
        (!query.appId || item.appId === query.appId) &&
        (!query.windowInstanceId || item.windowInstanceId === query.windowInstanceId) &&
        (!query.view || item.currentView === query.view) &&
        item.controllerInstanceId !== query.controllerInstanceId &&
        item.generation > Number(query.generation));
      if (replacements.length === 1) throw this.targetError("STALE_TARGET", "The exact UI controller has been replaced by a newer runtime incarnation.");
    }
    if (matches.length === 0) throw this.targetError("TARGET_NOT_FOUND", "No connected UI target matches the query.");
    if (matches.length > 1) throw this.targetError("AMBIGUOUS_TARGET", `UI target query matched ${matches.length} live surfaces.`);
    const target = matches[0];
    for (const [field, capabilities] of [["commandId", target.commands], ["controlId", target.controls]]) {
      if (!query[field]) continue;
      const candidates = (capabilities || []).filter(item => item.id === query[field]
        && (!query.componentInstanceId || item.componentInstanceId === query.componentInstanceId));
      if (candidates.length > 1) throw this.targetError("AMBIGUOUS_TARGET", "Capability exists in multiple live component instances.");
      if (query.requireReady !== false && candidates[0]?.readinessPhase && candidates[0].readinessPhase !== "ready") {
        throw this.targetError("TARGET_NOT_READY", "The owning component is still initializing.");
      }
    }
    if (query.generation !== undefined && Number(query.generation) !== target.generation) throw this.targetError("STALE_TARGET", "UI target generation changed.");
    if (query.requireReady !== false && target.readinessPhase !== "ready") throw this.targetError("TARGET_NOT_READY", `UI target readiness is '${target.readinessPhase || "unknown"}'.`);
    return target;
  }

  describeTarget(query = {}) {
    return this.publicTarget(this.resolveTarget(query));
  }

  surfaces({ detail = "full" } = {}) {
    return this.allTargets().map(item => {
      if (detail !== "compact") return this.publicTarget(item);
      const { commands, controls, tabs, menus, ...identity } = this.compactTarget(item);
      const runtime = {};
      for (const key of ["sessionId", "projectId", "projectDigest", "entrypoint"]) {
        if (item[key] !== undefined) runtime[key] = item[key];
      }
      return { ...identity, ...runtime, commandCount: commands.length,
        controlCount: controls.length, tabCount: tabs.length, menus };
    }).sort((left, right) => left.surface.localeCompare(right.surface)
      || String(left.windowInstanceId || "").localeCompare(String(right.windowInstanceId || ""))
      || left.controllerInstanceId.localeCompare(right.controllerInstanceId));
  }

  // The registered surface being momentarily absent right after a real
  // `surfaces()` listing showed it present is a known, repeatable, real
  // condition on a loaded host, confirmed live 2026-08-21 -- socket.io's
  // own connection (the WebView to this server, a separate layer from
  // whatever transport the CLI itself used to make this call) can flap
  // under contention, deleting the old registration on `disconnect` and
  // re-adding it moments later once the client reconnects. That
  // reconnect is normally quick, so retrying briefly here is far more
  // useful than failing a whole batch/eval outright on a timing gap the
  // caller has no way to work around itself.
  async findConnectedClient(surface, { retries = 6, retryDelayMs = 400 } = {}) {
    for (let attempt = 0; ; attempt++) {
      // A page reload (or a prior run that never cleanly navigated away)
      // can leave more than one registration under the same surface
      // NAME -- an exact instanceId match is unambiguous, but a bare
      // name lookup used to just take whichever entry the Map happened
      // to iterate to first (insertion order), which could silently
      // target a stale/dead registration while a live one existed.
      // Preferring the most recently updated match makes a bare-name
      // lookup mean "the current one", not "the oldest one still
      // lingering".
      const matches = [...this.clients.values()].filter(item => item.surface === surface || item.instanceId === surface);
      const target = matches.sort((left, right) => right.updatedAt - left.updatedAt)[0];
      if (target) return target;
      if (attempt >= retries) return null;
      await new Promise(resolve => setTimeout(resolve, retryDelayMs));
    }
  }

  /**
   * A page that does not answer a command may be frozen. Ask the native shell to probe
   * its window (DesktopWindowRpc.checkFrozenWindows' path): a frozen one gets its Wait / Reload
   * notice (or reloads, for a shell surface) even when nobody clicked in it.
   */
  probeUnanswered(target) {
    const window = target?.windowInstanceId || String(target?.surface || "").replace(/^shell:/, "");
    if (!window) return null;
    this.appServer?.io?.emit("desktop-window-probe", { window });
    return window;
  }

  async runBatch(surface, steps, timeout = 30_000, { actor = currentActor() } = {}) {
    if (!this.rawAutomationEnabled()) throw this.targetError("RAW_UI_DISABLED", "Selector/eval UI automation is development-only; use exact semantic control in an installed image.");
    // The Assistant gets no arbitrary script or blind coordinates: those could press a
    // human-only control the page-side check cannot see (UiController.runStep checks the rest).
    if (actor && (steps || []).some((step) => ["eval", "clickAt"].includes(String(step?.action || "")))) {
      throw this.targetError("HUMAN_ONLY", "Script and coordinate steps are for a developer's own os-cfg, not the Assistant.");
    }
    const target = await this.findConnectedClient(surface);
    if (!target) throw new Error(`UI surface is not connected: ${surface}`);
    // The Wallet holds decrypted secrets in its page; selector/eval steps there could
    // read them. Its exact semantic commands (which never return a secret) still work.
    if (UiControllerService.sealed(target)) throw this.targetError("SEALED_SURFACE", "This window holds secrets; raw UI automation (eval, inspect, selectors) is refused there. Use its semantic commands.");
    const requestId = randomUUID();
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        this.probeUnanswered(target);
        reject(this.targetError("TIMEOUT", `UI batch timed out on ${surface} after ${timeout} ms (a step that waits on the person needs a longer --timeout, up to 600000)`));
      }, timeout);
      this.pending.set(requestId, {
        socketId: target.socket?.id,
        // Always resolves, even when a step failed (result.ok === false)
        // -- a step-level failure is a normal, expected outcome of a
        // batch, not a transport error, and `result.results` is the
        // complete, ordered record of what happened at every step
        // (including whichever ones succeeded before the failure).
        // Rejecting here used to throw those results away entirely,
        // leaving only a single generic error string -- the caller
        // could tell THAT something failed but not what, or how far the
        // batch got first. Genuine transport-level failures (timeout,
        // surface disconnected mid-batch) still reject below/above,
        // since those really are exceptional.
        resolve: result => {
          clearTimeout(timer);
          this.pending.delete(requestId);
          resolve(result);
        }
      });
      const task = actor && !(steps || []).every(step => LOOKING_STEPS.has(String(step?.action || ""))) ? taskOf(actor, requestId) : null;
      if (task) agentTakes(target.socket.id, requestId, task);
      target.socket.emit("ui-controller:command", { requestId, instanceId: target.instanceId, startedAt: Date.now(), steps, ...(actor ? { actor } : {}), ...(task ? { task } : {}) });
    });
  }

  /**
   * A surface that holds secret values in its page: the Wallet (by app id or route surface) and the lock
   * screen, where the person types their password. The login screen stays open to raw steps on a
   * development image: `just instance login` fills it (bin/ui-login.js).
   */
  static sealed(target) {
    const appId = String(target?.appId || "");
    const surface = String(target?.surface || "");
    return UiControllerService.SEALED_APPS.has(appId) || surface === "lock" || /^app:wallet(\b|$)/u.test(surface);
  }

  /** True when the live command/control an operation names is marked human-only. */
  static humanOnly(target, operation) {
    const list = operation?.kind === "command" ? target?.commands : operation?.kind === "control" ? target?.controls : null;
    return (list || []).some((item) => item?.id === operation?.id && item.humanOnly === true
      && (!operation.componentInstanceId || item.componentInstanceId === operation.componentInstanceId));
  }

  async executeSemantic(query, operation, timeout = 30_000, { actor = currentActor() } = {}) {
    const target = this.resolveTarget(query);
    if (target.external || !target.socket) throw this.targetError("UNSUPPORTED_TARGET_OPERATION", "This structured target is controlled through its owning Runtime Bridge.");
    // A human-only control (an approval) is the person's to press: refused here for the
    // Assistant and stored automations, and again by the page's controller (actor sent below).
    if (actor && UiControllerService.humanOnly(target, operation)) {
      this.log?.event?.("warn", "ui.semantic.human-only", "Human-only control refused for a non-human actor", { actor, appId: target.appId || null, semanticId: operation?.id });
      throw humanOnlyError(operation?.id);
    }
    // A command that asks a person runs with the yes of its card, given for this value.
    const asks = actor && operation?.kind === "command" && (target.commands || []).some((item) => item?.id === operation.id && item.asksPerson === true);
    const yes = asks ? personsYes(`ui:${operation.id}`, { value: operation.value }) : null;
    if (asks && !yes) throw this.targetError("NEEDS_PERSON", NEEDS_YES);
    yes?.use();
    const lockedGeneration = target.generation;
    const audit = { appId: target.appId || null, surface: target.surface, windowInstanceId: target.windowInstanceId,
      controllerInstanceId: target.controllerInstanceId, generation: lockedGeneration, operationKind: operation?.kind, semanticId: operation?.id };
    // Never log operation.value: document contents, passwords and addresses
    // may be passed through otherwise harmless semantic controls.
    this.log?.event?.("info", "ui.semantic.request", "Exact semantic UI operation requested", audit);
    const requestId = randomUUID();
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(requestId); agentStepEnded(target.socket.id, requestId); this.probeUnanswered(target); reject(this.targetError("TIMEOUT", "Semantic UI operation timed out.")); }, timeout);
      this.pending.set(requestId, { socketId: target.socket?.id, resolve: result => {
        clearTimeout(timer);
        this.pending.delete(requestId);
        agentStepEnded(target.socket.id, requestId);
        const current = this.clients.get(target.socket.id);
        if (!current || current.controllerInstanceId !== target.controllerInstanceId || current.generation !== lockedGeneration || result.generation !== lockedGeneration) {
          this.log?.event?.("warn", "ui.semantic.stale", "Semantic UI target changed before verification", audit);
          reject(this.targetError("STALE_TARGET", "UI target changed during execution or verification."));
          return;
        }
        const verification = result.results?.[0]?.value?.verification;
        this.log?.event?.("info", "ui.semantic.result", "Exact semantic UI operation returned", {
          ...audit, dispatched: result.ok === true, verified: verification?.supported === true ? verification.passed === true : null
        });
        resolve(result);
      }});
      const task = actor && !LOOKS.has(operation?.id) ? taskOf(actor, requestId) : null;
      if (task) agentTakes(target.socket.id, requestId, task, { agreed: Boolean(yes) });
      target.socket.emit("ui-controller:command", { requestId, instanceId: target.controllerInstanceId, generation: lockedGeneration, startedAt: Date.now(), ...(actor ? { actor } : {}), ...(task ? { task } : {}), steps: [{ action: "semantic", ...operation,
        ...(query.componentInstanceId ? { componentInstanceId: query.componentInstanceId } : {}) }] });
    });
  }
}
