import { withBoxLaunch } from "./BoxLaunch.js";
import { BaseService, personEnvironment, childInput } from "../../../../user-session-server/src/runtime-kit/index.js";
import crypto from "crypto";
import fs, { constants } from "node:fs";
import { access, readFile, readdir, readlink, stat } from "node:fs/promises";

async function fileExistsSafe(targetPath) {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}
import path from "path";
import { spawn } from "child_process";
import { StringDecoder } from "node:string_decoder";
import { currentActor } from "../helpers/agent-actor.js";
import { protectedStore } from "../helpers/user-data-paths.js";
import { runningTerminalPrograms, TERMINAL_MARK } from "../helpers/terminal-programs.js";
import { hasOwnManager, inOwnArea, withNormalScore } from "../helpers/person-program.js";
import { serverText } from "../desktop/serverText.js";

const APP_ID = "org.appmage.Terminal";
const PTY_HELPER = process.env.APPMAGE_PTY_HELPER || "/usr/bin/appmage-pty-helper";
// the helper's own bounded wait is 1500 ms; this outer bound only covers a helper that is silent or wedged
const CLOSE_WAIT_MS = 3000;
// how long the person's systemd may take to give a terminal its own area before the terminal starts without one
const AREA_WAIT_MS = 5000;
const MAX_BACKLOG_BYTES = 1024 * 1024;
const MAX_INPUT_BYTES = 64 * 1024;
const MAX_TEXT_ZOOMS = 64;
/**
 * Bash keeps 500 commands and writes them only when it ends, each tab over the other's. So every command is
 * added to the history at once, and an ending tab adds instead of overwriting. The Up key still goes through
 * the tab's own commands first. A command typed with a space in front is not kept. The person's own .bashrc
 * is read later and wins for the sizes.
 */
const KEEP_HISTORY = "shopt -s histappend; history -a";
const HISTORY_SIZES = { HISTSIZE: "50000", HISTFILESIZE: "100000", HISTCONTROL: "ignoreboth" };
const DETACH_GRACE_MS = 5000;
const VALID_CLOSE_BEHAVIORS = new Set(["terminate-on-close", "keep-until-logout", "restore-fresh"]);
/** A tab with these ends when its last window goes. */
const ENDS_WITH_WINDOW = new Set(["terminate-on-close", "restore-fresh"]);

export default class PtySessionService extends BaseService {
  constructor(appServer, config = {}) {
    super(appServer, config);
    this.sessions = new Map();
    // per Unix user: the saved tab order (live session ids) and the selected tab, so every later persist keeps them
    this.restoreLayout = new Map();
    // one persistence queue per Unix user: saves are applied strictly one after another
    this.persistQueues = new Map();
    this.pendingRestore = null;
    this.streamTokens = new Map();
    this.disconnectTimers = new Map();
  }

  async initialize() {
    this.shuttingDown = false;
    this.identity = await this.appServer.getService("OSIdentityService");
    this.configuration = await this.appServer.getService("OSConfigurationService");
    this.log.info("PtySessionService initialized for local user PTYs.");
  }

  registerSocket(socket) {
    socket.on("terminal:input", (payload = {}, callback) => {
      this.handleStreamInput(socket, payload, callback);
    });
    socket.on("terminal:resize", (payload = {}, callback) => {
      this.handleStreamResize(socket, payload, callback);
    });
    socket.on("terminal:detach", (payload = {}, callback) => {
      const session = this.sessionForStream(socket, payload.streamToken);
      if (session) this.detachSocket(session, socket.id);
      callback?.({ success: Boolean(session) });
    });
    socket.on("disconnect", () => this.detachSocketFromAll(socket.id));
  }

  hasLiveBoxSession(id) {
    for (const request of this.boxLaunches?.values() || []) if (request.box.id === id) return true;
    for (const session of this.sessions.values()) if (session.boxId === id && !session.exited) return true;
    return false;
  }

  // Both Machines and App Center enter through the same Terminal tab path.
  // Opening a window alone says nothing about the requested Box session.
  async openBoxTab(id, tool, label, source) {
    const registry = await this.appServer.getService("DesktopAppRegistryService");
    const requests = this.boxLaunches ||= new Map();
    const requestId = crypto.randomUUID();
    const box = { id, tool, requestId };
    return withBoxLaunch(this.appServer, label || tool || "Box", async () => {
      let timer;
      try {
        return await new Promise((resolve, reject) => {
          requests.set(requestId, { box, label, source, resolve, reject });
          timer = setTimeout(() => reject(new Error("Terminal did not attach the Box session")), 25000);
          registry.launchApp("org.appmage.Terminal", { startupIntent: "new", tab: JSON.stringify({ box }) })
            .then(result => { if (result?.success === false) reject(new Error(result.error || "Terminal launch failed")); }, reject);
        });
      } finally {
        clearTimeout(timer);
        requests.delete(requestId);
      }
    });
  }

  async createSession(user, socketId, options = {}) {
    const box = options.box;
    const request = this.boxLaunches?.get(box?.requestId);
    if (box?.requestId) {
      if (!request || request.claimed || request.box.id !== box.id || request.box.tool !== box.tool) {
        throw new Error("Expired or mismatched Box launch");
      }
      request.claimed = true;
    }
    try {
      let label = request?.label || box?.tool;
      if (box && !request && !label) {
        const machines = await this.appServer.getService("org.appmage.Machines::MachinesService");
        label = (await machines.boxManager.find(box.id))?.name;
      }
      const start = () => this._spawnSession(user, box ? { ...options, title: label || "Box", titleLocked: true } : options, request?.source);
      const session = box && !request ? await withBoxLaunch(this.appServer, label || "Box", start) : await start();
      const attachment = this.attachSocket(session, socketId);
      await this.persistState(session.user);
      const result = { ...this.serializeSession(session), ...attachment, backlog: session.backlog };
      request?.resolve({ success: true, terminalAttached: true, sessionId: session.id });
      return result;
    } catch (error) {
      request?.reject(error);
      throw error;
    }
  }

  /** A session with no window attached yet -- the Assistant's own terminal. It is
   * listed like any other, so the Terminal app can open it to watch or take over. */
  /** `launch` is this process's own choice, never a request's: { argv, environment } for the program. */
  async createDetachedSession(user, options = {}, launch = {}) {
    const session = await this._spawnSession(user, options, undefined, launch);
    await this.persistState(session.user);
    return this.serializeSession(session);
  }

  /** Calls `listener(data)` for every chunk of output from `sessionId`; returns unsubscribe. */
  addOutputListener(sessionId, listener) {
    const session = this.sessions.get(sessionId);
    if (!session) throw Object.assign(new Error("No such terminal session"), { code: "SESSION_NOT_FOUND" });
    session.outputListeners ||= new Set();
    session.outputListeners.add(listener);
    return () => session.outputListeners?.delete(listener);
  }

  /** Calls `listener({ exitCode })` once when `sessionId` ends; returns unsubscribe. */
  addExitListener(sessionId, listener) {
    const session = this.sessions.get(sessionId);
    if (!session) throw Object.assign(new Error("No such terminal session"), { code: "SESSION_NOT_FOUND" });
    session.exitListeners ||= new Set();
    session.exitListeners.add(listener);
    return () => session.exitListeners?.delete(listener);
  }

  /** When a person last typed into `sessionId` from a terminal window (ms epoch, 0 = never). */
  lastUserInputAt(sessionId) {
    return this.sessions.get(sessionId)?.lastUserInputAt || 0;
  }

  /**
   * The /dev/pts/N of a session's shell (the Assistant's root jobs run on it). The
   * shell is the PTY helper's child; its stdin is the pty. Null when it cannot be found.
   */
  async ttyPath(sessionId) {
    const helperPid = this.sessions.get(sessionId)?.process?.pid;
    if (!helperPid) return null;
    let children = [];
    try {
      children = (await readFile(`/proc/${helperPid}/task/${helperPid}/children`, "utf8")).trim().split(/\s+/u).filter(Boolean);
    } catch {
      for (const entry of await readdir("/proc").catch(() => [])) {
        if (!/^\d+$/u.test(entry)) continue;
        const status = await readFile(`/proc/${entry}/stat`, "utf8").catch(() => "");
        if (Number(status.slice(status.lastIndexOf(")") + 2).split(" ")[1]) === helperPid) children.push(entry);
      }
    }
    for (const pid of children) {
      const tty = await readlink(`/proc/${pid}/fd/0`).catch(() => "");
      if (/^\/dev\/pts\/\d+$/u.test(tty)) return tty;
    }
    return null;
  }

  /** Ends one session by id (the owner check is the caller's: used for the agent's own). */
  killSessionById(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    this.killSession(session);
    this.persistState(session.user).catch(error => this.log.warn("Failed to persist terminal state after kill", error));
    return true;
  }

  async _spawnSession(user, options = {}, source, launch = {}) {
    this.assertUser(user);
    user = this.identity.resolveUserByName(user.username);
    const settings = await this.getSettings(user);
    const profile = this.safeId(options.profile || "default", "default");
    const profileDefinition = await this.profileFor(user, profile);
    // exactShell (the Assistant's sandbox launcher): that program or nothing -- never
    // a fallback to the user's own shell, which would run the agent unconfined.
    let argv;
    if (options.box) {
      if (options.command || options.shell || options.cwd) throw new Error("Box terminals cannot override the launch program or folder");
      const { id, tool } = options.box;
      if (tool) {
        const center = await this.appServer.getService("AppCenterService");
        argv = await (source || center.providers.get("cli")).cliArguments(tool, true, undefined, id);
      } else {
        const machines = await this.appServer.getService("org.appmage.Machines::MachinesService");
        argv = await machines.boxManager.terminalArgs(id);
      }
      if (!Array.isArray(argv) || argv[0] !== "--remote=false" || argv[1] !== "exec") throw new Error("Invalid Box launch");
    }
    const id = crypto.randomUUID();
    // The Box runs its programs away from this process; the mark is how runningPrograms finds them.
    if (options.box) argv = [argv[0], argv[1], `--env=${TERMINAL_MARK}=${id}`, ...argv.slice(2)];
    if (launch.argv) argv = launch.argv.map(String);
    const shell = options.box ? await this.requireExecutable("/usr/bin/podman") : options.exactShell ? await this.requireExecutable(options.shell) : await this.resolveShell(user, options.shell || profileDefinition.shell);
    const cwd = await this.resolveCwd(user, options.cwd);
    const cols = this.clampDimension(options.cols, 80, 10, 500);
    const rows = this.clampDimension(options.rows, 24, 4, 300);
    const closeBehavior = options.box ? "terminate-on-close" : VALID_CLOSE_BEHAVIORS.has(options.closeBehavior)
      ? options.closeBehavior
      : settings.closeBehavior;
    // a stable restore identity: kept across restarts through the saved descriptor, never an access capability
    const restoreKey = /^[0-9a-f-]{36}$/u.test(String(options.restoreKey || "")) ? String(options.restoreKey) : crypto.randomUUID();
    const env = { ...this.buildEnvironment(user, shell, profile), ...launch.environment };
    // Podman must inherit the same storage configuration as the provider.
    // The local shell default may point at a different per-user graph root.
    if (options.box) delete env.CONTAINERS_STORAGE_CONF;
    // A terminal the Assistant (or a stored automation) starts says so to everything it runs:
    // os-cfg sends the mark with every request, and the session runtime refuses agent: false
    // methods and human-only controls for it (helpers/agent-actor.js). Children inherit it; a
    // command could unset it, which is why each command the Assistant types asks the person
    // first (runsCode). os-ui-controller.md §"Assistant-started terminals".
    const actor = currentActor() || (["assistant", "automation"].includes(options.actor) ? options.actor : null);
    if (actor) env.APPMAGE_ACTOR = actor;

    if (options.box?.requestId && !this.boxLaunches?.has(options.box.requestId)) throw new Error("Box launch expired");
    const process = await this.startPtyHelper(id, { shell, cwd, cols, rows, user, env, argv });

    const session = {
      id,
      restoreKey,
      ownerKey: this.ownerKey(user),
      user: { username: user.username, uid: Number(user.uid), gid: Number(user.gid), home: user.home },
      process,
      profile,
      shell,
      cwd,
      cols,
      rows,
      ...(options.box ? { boxId: options.box.id } : {}),
      title: options.title || options.box?.tool || (options.box ? "Box" : path.basename(shell)),
      titleLocked: Boolean(options.titleLocked),
      closeBehavior,
      createdAt: new Date().toISOString(),
      lastActivityAt: Date.now(),
      exited: false,
      exitCode: null,
      backlog: "",
      outputRevision: 0,
      sockets: new Set(),
      ...(actor ? { actor } : {})
    };

    process.onData(data => this.handleOutput(session, data));
    // The reason is told before the end: the shell itself may be the program that ran out of memory.
    let told = null;
    process.onOutOfMemory?.(ended => { told = Promise.all([told, this.handleOutOfMemory(session, ended).catch(error => this.log.warn("Terminal memory message failed", error))]); });
    process.onExit(event => (told ? told.then(() => this.handleExit(session, event)) : this.handleExit(session, event)));
    this.sessions.set(id, session);

    if (options.command) {
      setTimeout(() => {
        try {
          if (!session.exited) {
            process.write(`${options.command}\n`);
          }
        } catch (err) {
          this.log.error(`Failed to write startup command to session ${session.id}:`, err);
        }
      }, 300);
    }

    this.log.info(`Created PTY ${id} for uid ${user.uid} using ${shell}.`);
    return session;
  }

  async attachSession(user, socketId, sessionId) {
    const session = this.requireOwnedSession(user, sessionId);
    const attachment = this.attachSocket(session, socketId);
    return { ...this.serializeSession(session), ...attachment, backlog: session.backlog };
  }

  /** The user's live sessions in saved tab order; sessions the saved order does not mention follow in creation order. */
  orderedSessions(user) {
    const ownerKey = this.ownerKey(user);
    const owned = [...this.sessions.values()].filter(session => session.ownerKey === ownerKey);
    const layout = this.restoreLayout.get(ownerKey);
    if (!layout) return owned;
    const rank = new Map(layout.ids.map((id, index) => [id, index]));
    return owned.map((session, creation) => ({ session, creation }))
      .sort((a, b) => (rank.has(a.session.id) ? rank.get(a.session.id) : layout.ids.length + a.creation) - (rank.has(b.session.id) ? rank.get(b.session.id) : layout.ids.length + b.creation))
      .map(item => item.session);
  }

  listSessions(user) {
    return this.orderedSessions(user).map(session => this.serializeSession(session));
  }

  /**
   * The user's terminals that run a program now: [{ sessionId, title, program, endsWithWindow }]. `program` is ""
   * when it cannot be seen. `endsWithWindow` says the window of `socketId` takes it along when it closes: the tab
   * is not kept until log out and no other window shows it.
   */
  async runningPrograms(user, { sessionIds, socketId } = {}) {
    const wanted = sessionIds && new Set(sessionIds);
    const sessions = this.orderedSessions(user).filter(session => !session.exited && session.process?.pid && (!wanted || wanted.has(session.id)));
    const running = await runningTerminalPrograms(sessions.map(session => ({ id: session.id, helperPid: session.process.pid, box: Boolean(session.boxId) })));
    return sessions.filter(session => running.has(session.id)).map(session => ({
      sessionId: session.id, title: session.title, program: running.get(session.id),
      endsWithWindow: ENDS_WITH_WINDOW.has(session.closeBehavior) && ![...session.sockets].some(id => id !== socketId)
    }));
  }

  writeInput(user, sessionId, data) {
    const session = this.requireOwnedSession(user, sessionId);
    if (session.exited) throw Object.assign(new Error("Terminal session has exited"), { code: "SESSION_EXITED" });
    const bytes = Buffer.byteLength(data, "utf8");
    if (!bytes || bytes > 8192) throw Object.assign(new Error("Terminal input must be 1–8192 UTF-8 bytes"), { code: "INPUT_SIZE_INVALID" });
    session.process.write(data);
    session.lastActivityAt = Date.now();
    return { accepted: true, sessionId: session.id, bytes };
  }

  readOutputSnapshot(user, sessionId, maxBytes = 4096) {
    const session = this.requireOwnedSession(user, sessionId);
    const limit = Number.isInteger(maxBytes) ? Math.max(256, Math.min(maxBytes, 16384)) : 4096;
    const backlog = Buffer.from(session.backlog || "", "utf8");
    let start = Math.max(0, backlog.length - limit);
    while (start < backlog.length && (backlog[start] & 0xc0) === 0x80) start += 1;
    const tail = backlog.subarray(start);
    return { sessionId: session.id, exited: session.exited, exitCode: session.exitCode,
      lastActivityAt: session.lastActivityAt, outputRevision: session.outputRevision || 0,
      ...(session.endedForMemory ? { endedForMemory: session.endedForMemory } : {}),
      output: tail.toString("utf8"),
      outputBytes: tail.length, truncated: backlog.length > tail.length };
  }

  async listProfiles(user) {
    this.assertUser(user);
    user = this.identity.resolveUserByName(user.username);
    const profiles = await this.availableProfiles(user);
    return profiles.map(({ id, label, shell }) => ({ id, label, shell }));
  }

  /**
   * Close one tab's PTY. Three separate scopes are reported, never merged: the session is removed (always, this is
   * what success means), `shell` is what the helper observed about the shell it spawned, and `descendants` is always
   * "not-verified" because SIGHUP-ignoring jobs (nohup, disown, setsid) legitimately outlive a closed tab.
   */
  async closeSession(user, sessionId) {
    const session = this.requireOwnedSession(user, sessionId);
    if (!session.closing) {
      session.closing = (async () => {
        if (session.exited) {
          // a helper that died without a confirmed exit frame is NOT a shell exit, whatever its own status was
          return session.shellExitConfirmed === true && Number.isInteger(session.exitCode)
            ? { state: "exited", exitCode: session.exitCode, waitedMs: 0 }
            : { state: "unknown", reason: "helper-ended-without-shell-exit", waitedMs: 0 };
        }
        if (typeof session.process?.close === "function") return session.process.close({ waitMs: this.closeWaitMs || CLOSE_WAIT_MS });
        try { session.process.kill(); } catch { /* reported as unknown below */ }
        return { state: "unknown", waitedMs: 0 };
      })();
    }
    const shell = await session.closing;
    this.killSession(session);
    await this.persistState(user);
    return { success: true, shell, descendants: "not-verified" };
  }

  async detachSession(user, socketId, sessionId) {
    const session = this.requireOwnedSession(user, sessionId);
    this.detachSocket(session, socketId);
    return { success: true };
  }

  async createFromRestore(user, socketId, descriptor = {}) {
    // The RPC passes only the safe fields back, so the saved identity is matched by the first unclaimed saved descriptor
    // that is identical in those fields: restore replays descriptors in saved order, which makes this exact.
    let restoreKey = null;
    let restoredActive = false;
    const ownerKey = this.ownerKey(user);
    let batch = this.pendingRestore?.ownerKey === ownerKey && this.pendingRestore.expires > Date.now() ? this.pendingRestore : null;
    if (!batch) {
      try {
        const saved = JSON.parse(await fs.promises.readFile(this.statePath(user), "utf8"));
        batch = { ownerKey, expires: Date.now() + 15_000, descriptors: Array.isArray(saved.sessions) ? saved.sessions.slice(0, 64) : [], claimed: new Set() };
        this.pendingRestore = batch;
      } catch { /* no saved state: a fresh identity is minted */ }
    }
    if (batch) {
      const live = new Set([...this.sessions.values()].map(session => session.restoreKey));
      const same = item => item && ["profile", "shell", "cwd", "title", "closeBehavior"].every(key => item[key] === descriptor[key])
        && Boolean(item.titleLocked) === Boolean(descriptor.titleLocked);
      const match = batch.descriptors.find(item => same(item) && typeof item.restoreKey === "string" && !batch.claimed.has(item.restoreKey) && !live.has(item.restoreKey));
      if (match) { restoreKey = match.restoreKey; batch.claimed.add(match.restoreKey); restoredActive = match.active === true; }
    }
    const created = await this.createSessionFromDescriptor(user, socketId, descriptor, restoreKey);
    if (restoredActive) {
      // the tab that was selected when the state was saved is selected again, by identity
      this.restoreLayout.set(ownerKey, { ids: this.orderedSessions(user).map(session => session.id), active: created.id });
      await this.persistState(user);
    }
    return created;
  }

  async createSessionFromDescriptor(user, socketId, descriptor, restoreKey) {
    return this.createSession(user, socketId, {
      restoreKey,
      profile: descriptor.profile,
      shell: descriptor.shell,
      cwd: descriptor.cwd,
      title: descriptor.title,
      titleLocked: descriptor.titleLocked,
      closeBehavior: descriptor.closeBehavior,
      cols: descriptor.cols,
      rows: descriptor.rows
    });
  }

  async setSessionTitle(user, sessionId, { title, locked }) {
    const session = this.requireOwnedSession(user, sessionId);
    if (!locked && session.titleLocked && title) return this.serializeSession(session);
    session.titleLocked = Boolean(locked);
    session.title = String(title || path.basename(session.shell)).trim().slice(0, 256);
    await this.persistState(user);
    return this.serializeSession(session);
  }

  async getRestoreState(user) {
    const statePath = this.statePath(user);
    try {
      const data = JSON.parse(await fs.promises.readFile(statePath, "utf8"));
      const sessions = Array.isArray(data.sessions) ? data.sessions : [];
      const activeRestoreKey = typeof data.activeRestoreKey === "string" ? data.activeRestoreKey
        : (sessions.find(item => item?.active === true)?.restoreKey || null);
      return { version: 1, activeSessionId: data.activeSessionId || null, activeRestoreKey, sessions };
    } catch {
      return { version: 1, activeSessionId: null, activeRestoreKey: null, sessions: [] };
    }
  }

  /**
   * Save the tab order and the selected tab by session identity. Unknown, foreign or duplicate ids and a selected tab that
   * is not in the list are rejected instead of being dropped, and the result names exactly what was saved.
   */
  async saveRestoreOrder(user, { sessionIds = [], activeSessionId = null } = {}) {
    const ownerKey = this.ownerKey(user);
    if (!Array.isArray(sessionIds)) throw Object.assign(new Error("sessionIds must be a list"), { code: "INVALID_ORDER" });
    if (new Set(sessionIds).size !== sessionIds.length) throw Object.assign(new Error("Duplicate terminal ids in the saved order"), { code: "DUPLICATE_SESSION" });
    const unknown = sessionIds.filter(id => { const session = this.sessions.get(id); return !session || session.ownerKey !== ownerKey; });
    if (unknown.length) throw Object.assign(new Error("The saved order names terminals this user does not own"), { code: "UNKNOWN_SESSION", count: unknown.length });
    if (activeSessionId !== null && !sessionIds.includes(activeSessionId)) throw Object.assign(new Error("The selected terminal is not in the saved order"), { code: "INVALID_ACTIVE" });
    return this.serializedPersist(ownerKey, async () => {
      // the new layout is computed first, written, and only then adopted: a failed write leaves the previous order intact
      const next = { ids: [...sessionIds], active: activeSessionId };
      const previous = this.restoreLayout.get(ownerKey);
      this.restoreLayout.set(ownerKey, next);
      const all = this.orderedSessions(user);
      try {
        await this.writeState(user, all, activeSessionId);
      } catch (error) {
        if (previous) this.restoreLayout.set(ownerKey, previous); else this.restoreLayout.delete(ownerKey);
        throw Object.assign(new Error("The terminal order could not be saved"), { code: "PERSISTENCE_FAILED", cause: error?.code });
      }
      return { success: true, sessionIds: all.map(session => session.id), activeSessionId };
    });
  }

  /** Run one persistence operation after every earlier one for the same user has settled (failures do not block the queue). */
  serializedPersist(ownerKey, operation) {
    this.persistQueues ||= new Map();
    const previous = this.persistQueues.get(ownerKey) || Promise.resolve();
    const run = previous.catch(() => {}).then(operation);
    const tail = run.catch(() => {});
    this.persistQueues.set(ownerKey, tail);
    tail.then(() => { if (this.persistQueues.get(ownerKey) === tail) this.persistQueues.delete(ownerKey); });
    return run;
  }

  async getSettings(user) {
    const defaults = {
      closeBehavior: "keep-until-logout",
      restoreLastSession: true,
      renderer: "auto",
      scrollback: 10000,
      fontSize: 13,
      cursorBlink: true,
      defaultProfile: "default",
      tabsOrientation: "horizontal",
      textZoom: {} // for each profile, the steps larger or smaller than fontSize
    };
    try {
      const file = this.settingsPath(user);
      const stored = JSON.parse(await fs.promises.readFile(file, "utf8"));
      const merged = { ...defaults, ...stored };
      if (!VALID_CLOSE_BEHAVIORS.has(merged.closeBehavior)) merged.closeBehavior = defaults.closeBehavior;
      merged.scrollback = this.clampDimension(merged.scrollback, defaults.scrollback, 100, 100000);
      merged.fontSize = this.clampDimension(merged.fontSize, defaults.fontSize, 9, 28);
      if (!["horizontal", "vertical"].includes(merged.tabsOrientation)) merged.tabsOrientation = defaults.tabsOrientation;
      const zooms = merged.textZoom && typeof merged.textZoom === "object" ? Object.entries(merged.textZoom) : [];
      merged.textZoom = Object.fromEntries(zooms.filter(([, steps]) => Number.isInteger(steps) && steps && Math.abs(steps) <= 40).slice(-MAX_TEXT_ZOOMS));
      return merged;
    } catch {
      return defaults;
    }
  }

  /** One change after another: two windows that save at the same time don't undo each other's setting. */
  saveSettings(user, settings = {}) {
    return this.serializedPersist(`settings:${this.ownerKey(user)}`, () => this.writeSettings(user, settings));
  }

  async writeSettings(user, settings) {
    const current = await this.getSettings(user);
    // the changed profile goes last: the oldest ones are forgotten first
    const { [this.safeId(settings.textZoom?.profile, "default")]: _before, ...others } = current.textZoom;
    const next = {
      ...current,
      closeBehavior: VALID_CLOSE_BEHAVIORS.has(settings.closeBehavior) ? settings.closeBehavior : current.closeBehavior,
      restoreLastSession: settings.restoreLastSession === undefined ? current.restoreLastSession : Boolean(settings.restoreLastSession),
      renderer: ["auto", "webgl", "dom"].includes(settings.renderer) ? settings.renderer : current.renderer,
      scrollback: this.clampDimension(settings.scrollback, current.scrollback, 100, 100000),
      fontSize: this.clampDimension(settings.fontSize, current.fontSize, 9, 28),
      cursorBlink: settings.cursorBlink === undefined ? current.cursorBlink : Boolean(settings.cursorBlink),
      defaultProfile: this.safeId(settings.defaultProfile || current.defaultProfile, "default"),
      tabsOrientation: ["horizontal", "vertical"].includes(settings.tabsOrientation) ? settings.tabsOrientation : current.tabsOrientation,
      textZoom: settings.textZoom ? { ...others, [this.safeId(settings.textZoom.profile, "default")]: settings.textZoom.steps } : current.textZoom
    };
    await this.atomicJsonWrite(this.settingsPath(user), next, user);
    return next;
  }

  handleStreamInput(socket, payload, callback) {
    try {
      const session = this.sessionForStream(socket, payload.streamToken);
      if (!session || session.exited) throw new Error("Terminal stream is unavailable.");
      const data = String(payload.data ?? "");
      if (Buffer.byteLength(data, "utf8") > MAX_INPUT_BYTES) throw new Error("Terminal input frame is too large.");
      session.process.write(data);
      session.lastActivityAt = Date.now();
      session.lastUserInputAt = Date.now();
      callback?.({ success: true });
    } catch (error) {
      this.log.error("handleStreamInput failed", error);
      callback?.({ success: false, error: error.message });
    }
  }

  /**
   * The helper of terminal ID, with everything that runs in the tab, in an area of its own below the person's systemd: a
   * program that runs out of memory there ends alone, not this server and the other tabs with it. When systemd can't
   * give one, the terminal still opens, inside this server's own area: it may be what the person needs to repair that.
   */
  async startPtyHelper(id, options) {
    if (await hasOwnManager(options.user.uid)) {
      const helper = this.spawnPtyHelper({ ...options, area: `app-${APP_ID}-${id.replaceAll("-", "")}.scope` });
      if (!helper.started || await helper.started) return helper;
      this.log.warn(`Terminal ${id} got no area of its own; it starts inside the session server's.`);
    }
    return this.spawnPtyHelper(options);
  }

  spawnPtyHelper({ shell, cwd, cols, rows, user, env, argv, area = null }) {
    const helper = [
      this.ptyHelperPath || PTY_HELPER,
      "--shell", shell,
      "--cwd", cwd,
      "--uid", String(user.uid),
      "--gid", String(user.gid),
      "--cols", String(cols),
      "--rows", String(rows),
      ...(area ? ["--own-area"] : []),
      ...(argv ? ["--argv-json", JSON.stringify(argv)] : [])
    ];
    const [file, ...args] = area ? inOwnArea(helper, { unit: area, description: "Terminal", limits: this.areaLimits, systemdRun: this.systemdRun }) : withNormalScore(helper);
    const child = spawn(file, args, { stdio: ["pipe", "pipe", "pipe"], env: personEnvironment(env) });
    // The caller first waits for `started`: what arrives before it listens is kept for it.
    const listeners = { data: new Set(), exit: new Set(), memory: new Set() };
    const early = { data: [], exit: [], memory: [] };
    const tell = (kind, value) => {
      if (!listeners[kind].size) early[kind].push(value);
      for (const listener of listeners[kind]) listener(value);
    };
    const listen = (kind, listener) => {
      listeners[kind].add(listener);
      for (const value of early[kind].splice(0)) listener(value);
    };
    let markStarted;
    const started = new Promise(resolve => { markStarted = resolve; });
    const areaTimer = area && setTimeout(async () => {
      // still the launcher, not the helper: systemd did not answer (a helper that says nothing is an older one)
      const waiting = (await readFile(`/proc/${child.pid}/comm`, "utf8").catch(() => "")).trim() === "systemd-run";
      if (waiting) child.kill("SIGKILL");
      markStarted(!waiting);
    }, AREA_WAIT_MS);
    // close() bookkeeping: what the helper itself observed about ITS shell child, never inferred
    const closeWaiters = new Set();
    let shellExit = null;        // { exitCode } once the helper's wait() saw the shell exit
    let closedReport = null;     // { waitedMs } when the helper's bounded wait ended with the shell still running
    let helperGone = false;
    const settleClosers = () => { for (const check of [...closeWaiters]) check(); };
    let stdoutBuffer = "";
    // one UTF-8 stream per PTY: a character split across two helper reads is joined, never turned into U+FFFD
    const outputDecoder = new StringDecoder("utf8");
    let exitDelivered = false;
    const deliverExit = event => {
      if (exitDelivered) return;
      exitDelivered = true;
      tell("exit", event);
    };
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", chunk => {
      stdoutBuffer += chunk;
      const lines = stdoutBuffer.split("\n");
      stdoutBuffer = lines.pop() || "";
      for (const line of lines) {
        try {
          const message = JSON.parse(line);
          clearTimeout(areaTimer);
          markStarted(true);
          if (message.type === "data") {
            const data = outputDecoder.write(Buffer.from(message.data || "", "base64"));
            if (data) tell("data", data);
          } else if (message.type === "out-of-memory") {
            if (Number.isInteger(message.ended) && message.ended > 0) tell("memory", message.ended);
          } else if (message.type === "exit") {
            // only a well-formed exit frame from the helper's own wait() is a confirmed shell exit; a malformed one is
            // never promoted (no Number(undefined || 0) success), the helper's later close reports an UNCONFIRMED end
            if (Number.isInteger(message.exitCode) && message.exitCode >= 0 && message.exitCode <= 255) {
              shellExit = { exitCode: message.exitCode };
              settleClosers();
              deliverExit({ exitCode: message.exitCode, signal: 0, shellExitConfirmed: true });
            } else {
              this.log.warn("Ignored PTY helper exit frame without a valid exit code");
            }
          } else if (message.type === "closed") {
            // the helper's own explicit outcome: still-running (its bounded wait ended) or unknown (it could not observe)
            closedReport = {
              shell: message.shell === "still-running" ? "still-running" : "unknown",
              reason: typeof message.reason === "string" ? message.reason.replace(/[^a-z-]/gu, "").slice(0, 40) : null
            };
            settleClosers();
          }
        } catch (error) {
          this.log.warn("Ignored malformed PTY helper frame", error);
        }
      }
    });
    // a write to a helper that already ended (a close racing its exit) must be a logged no-op, never an unhandled stream error
    const input = childInput(child, error => { if (error?.code !== "EPIPE") this.log.warn(`PTY helper input error: ${error?.message || error}`); });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", data => this.log.warn(`PTY helper: ${String(data).trim()}`));
    // `close`, not `exit`: every stdout frame (including the shell's exit frame) is consumed before the helper counts as gone.
    // Helper death is NOT shell exit: with no confirmed frame the end is reported with a null exit code.
    child.on("close", (code, signal) => {
      clearTimeout(areaTimer);
      markStarted(false);
      helperGone = true;
      settleClosers();
      deliverExit({ exitCode: null, signal: signal || 0, shellExitConfirmed: false, helperExitCode: Number.isInteger(code) ? code : null });
    });
    child.on("error", error => {
      this.log.warn("PTY helper error", { error: error?.code });
      if (child.pid) return; // it runs; this was about a signal
      clearTimeout(areaTimer);
      markStarted(false);
      helperGone = true;
      settleClosers();
      deliverExit({ exitCode: null, signal: 0, shellExitConfirmed: false, helperExitCode: null });
    });
    const send = message => {
      if (input.destroyed) throw Object.assign(new Error("PTY helper input stream is closed"), { code: "PTY_UNAVAILABLE" });
      const frame = `${JSON.stringify(message)}\n`;
      if (input.writableLength + Buffer.byteLength(frame, "utf8") > 256 * 1024) {
        throw Object.assign(new Error("PTY helper input is backpressured"), { code: "PTY_BACKPRESSURE" });
      }
      input.write(frame);
    };
    return {
      pid: child.pid,
      started,
      onData: listener => listen("data", listener),
      onExit: listener => listen("exit", listener),
      onOutOfMemory: listener => listen("memory", listener),
      write: data => send({ type: "input", data: Buffer.from(data, "utf8").toString("base64") }),
      resize: (nextCols, nextRows) => send({ type: "resize", cols: nextCols, rows: nextRows }),
      kill: () => {
        try { send({ type: "kill" }); } catch { /* SIGTERM fallback still runs below. */ }
        setTimeout(() => { if (!child.killed) child.kill("SIGTERM"); }, 500).unref?.();
      },
      // Ask the helper to hang up and report what it OBSERVED about the shell it spawned: `exited` (its wait() returned),
      // `still-running` (its bounded wait ended first, it reported that) or `unknown` (helper gone or silent without
      // confirming). Never TERM/KILL: surviving jobs are valid, and a descendant's state is never inferred from this.
      close: ({ waitMs = 3000 } = {}) => new Promise(resolve => {
        const started = Date.now();
        let timer = null;
        let settled = false;
        const finish = result => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          closeWaiters.delete(check);
          resolve({ ...result, waitedMs: Date.now() - started });
        };
        const check = () => {
          if (shellExit) finish({ state: "exited", exitCode: shellExit.exitCode });
          else if (closedReport) finish({ state: closedReport.shell, ...(closedReport.reason ? { reason: closedReport.reason } : {}) });
          else if (helperGone) finish({ state: "unknown" });
        };
        closeWaiters.add(check);
        timer = setTimeout(() => finish({ state: "unknown" }), waitMs);
        timer.unref?.();
        try { send({ type: "kill" }); } catch { /* the helper is already gone: check() below reports what was observed */ }
        check();
      })
    };
  }

  handleStreamResize(socket, payload, callback) {
    try {
      const session = this.sessionForStream(socket, payload.streamToken);
      if (!session || session.exited) throw new Error("Terminal stream is unavailable.");
      const cols = this.clampDimension(payload.cols, session.cols, 10, 500);
      const rows = this.clampDimension(payload.rows, session.rows, 4, 300);
      session.process.resize(cols, rows);
      session.cols = cols;
      session.rows = rows;
      session.lastActivityAt = Date.now();
      callback?.({ success: true });
    } catch (error) {
      callback?.({ success: false, error: error.message });
    }
  }

  // Programs set their terminal title with OSC 0/2 (Claude Code and Codex
  // animate a spinner there while working). The client's single xterm only
  // parses the visible tab, so the server reads titles for every session and
  // announces them: a background tab's title is exactly where that activity
  // needs to be visible. Returns the last complete title in this chunk.
  static extractTitle(session, data) {
    const text = (session.titleCarry || "") + data;
    let title = null;
    let consumed = 0;
    const pattern = /\x1b\][02];([^\x07\x1b]{0,512})(?:\x07|\x1b\\)/g;
    for (let match; (match = pattern.exec(text));) { title = match[1]; consumed = pattern.lastIndex; }
    // Keep an unfinished sequence split across chunks, bounded.
    const open = text.lastIndexOf("\x1b]");
    session.titleCarry = open >= consumed && text.length - open <= 520 ? text.slice(open) : "";
    return title;
  }

  noteOutputTitle(session, data) {
    if (!data.includes("\x1b]") && !session.titleCarry) return;
    const raw = PtySessionService.extractTitle(session, data);
    const title = raw === null ? null : raw.trim().slice(0, 256);
    if (!title || session.titleLocked || title === session.title) return;
    session.title = title;
    this.appServer?.io?.emit?.("terminal:title", { sessionId: session.id, title });
    // Spinners change the title many times a second; persist at most every 5 s.
    if (!session.titlePersistTimer) {
      session.titlePersistTimer = setTimeout(() => {
        session.titlePersistTimer = null;
        this.persistState(session.user).catch(() => {});
      }, 5000);
    }
  }

  handleOutput(session, data) {
    this.noteOutputTitle(session, data);
    session.lastActivityAt = Date.now();
    session.backlog = this.appendBounded(session.backlog, data, MAX_BACKLOG_BYTES);
    session.outputRevision = (session.outputRevision || 0) + 1;
    for (const listener of session.outputListeners || []) {
      try { listener(data); } catch (error) { this.log.warn("Terminal output listener failed", error); }
    }
    for (const socketId of session.sockets) {
      const socket = this.appServer.io.sockets.sockets.get(socketId);
      socket?.emit("terminal:data", { sessionId: session.id, data });
    }
  }

  /** The kernel ended programs of this terminal because the memory was full: the tab says so, also when it is opened later. */
  async handleOutOfMemory(session, ended) {
    session.endedForMemory = (session.endedForMemory || 0) + ended;
    this.log.warn(`PTY ${session.id}: ${ended} program(s) ended for lack of memory.`);
    const t = await serverText(this.appServer);
    const text = ended === 1
      ? t("A program in this terminal needed more memory than there is and was ended. Your other terminals and windows keep running.")
      : t("Programs in this terminal needed more memory than there is and were ended. Your other terminals and windows keep running.");
    this.handleOutput(session, `\r\n\x1b[33m[${text}]\x1b[0m\r\n`);
  }

  handleExit(session, event) {
    session.exited = true;
    session.shellExitConfirmed = event.shellExitConfirmed === true && Number.isInteger(event.exitCode);
    session.exitCode = session.shellExitConfirmed ? event.exitCode : null;
    this.log.info(session.shellExitConfirmed
      ? `PTY ${session.id} shell exited with code ${event.exitCode}.`
      : `PTY ${session.id} helper ended without a confirmed shell exit (signal ${event.signal || 0}).`);
    for (const socketId of session.sockets) {
      const socket = this.appServer.io.sockets.sockets.get(socketId);
      socket?.emit("terminal:exit", { sessionId: session.id, exitCode: session.exitCode, shellExitConfirmed: session.shellExitConfirmed, signal: event.signal || null });
    }
    for (const listener of session.exitListeners || []) {
      try { listener({ exitCode: session.exitCode }); } catch (error) { this.log.warn("Terminal exit listener failed", error); }
    }
    this.revokeTokensForSession(session.id);
    this.persistState(session.user).catch(error => this.log.warn("Failed to persist terminal exit state", error));
  }

  attachSocket(session, socketId) {
    if (!socketId) throw new Error("A live socket is required to attach a terminal.");
    for (const [token, binding] of this.streamTokens.entries()) {
      if (binding.sessionId === session.id && binding.socketId === socketId) this.streamTokens.delete(token);
    }
    session.sockets.add(socketId);
    const timer = this.disconnectTimers.get(session.id);
    if (timer) clearTimeout(timer);
    this.disconnectTimers.delete(session.id);
    const streamToken = crypto.randomBytes(32).toString("base64url");
    this.streamTokens.set(streamToken, { sessionId: session.id, socketId });
    return { streamToken };
  }

  detachSocket(session, socketId) {
    session.sockets.delete(socketId);
    for (const [token, binding] of this.streamTokens.entries()) {
      if (binding.sessionId === session.id && binding.socketId === socketId) this.streamTokens.delete(token);
    }
    if (session.sockets.size === 0 && ENDS_WITH_WINDOW.has(session.closeBehavior) && !session.exited) {
      const timer = setTimeout(() => {
        if (session.sockets.size === 0 && !session.exited) this.killSession(session);
      }, DETACH_GRACE_MS);
      this.disconnectTimers.set(session.id, timer);
    }
  }

  detachSocketFromAll(socketId) {
    for (const session of this.sessions.values()) {
      if (session.sockets.has(socketId)) this.detachSocket(session, socketId);
    }
  }

  sessionForStream(socket, streamToken) {
    if (!streamToken || typeof streamToken !== "string") {
      this.log.warn("sessionForStream: invalid token", { streamToken });
      return null;
    }
    const binding = this.streamTokens.get(streamToken);
    if (!binding) {
      this.log.warn("sessionForStream: token not found in map", { streamToken });
      return null;
    }
    if (binding.socketId !== socket.id) {
      this.log.warn("sessionForStream: socketId mismatch", { bindingSocketId: binding.socketId, socketId: socket.id });
      return null;
    }
    const session = this.sessions.get(binding.sessionId);
    if (!session) {
      this.log.warn("sessionForStream: session not found", { sessionId: binding.sessionId });
      return null;
    }
    if (!session.sockets.has(socket.id)) {
      this.log.warn("sessionForStream: session does not have socket", { socketId: socket.id, sessionSockets: [...session.sockets] });
      return null;
    }
    return session;
  }

  requireOwnedSession(user, sessionId) {
    const session = this.sessions.get(String(sessionId || ""));
    if (!session || session.ownerKey !== this.ownerKey(user)) throw new Error("Terminal session not found.");
    return session;
  }

  killSession(session) {
    if (!session.exited) {
      try { session.process.kill(); } catch {}
    }
    session.exited = true;
    this.revokeTokensForSession(session.id);
    this.sessions.delete(session.id);
    const timer = this.disconnectTimers.get(session.id);
    if (timer) clearTimeout(timer);
    this.disconnectTimers.delete(session.id);
  }

  // This service had no destroy() at all -- any open terminal's spawned PTY
  // helper child process (spawnPtyHelper()) was never explicitly told to
  // exit on shutdown, the same class of bug already fixed for
  // WhatsAppBridgeManager and the rootctl watcher services (RootJobService
  // etc): confirmed live 2026-09-02 as a real remaining contributor to
  // user-session-server@1000.service's cgroup staying non-empty for ~8s
  // after this process's own main thread had already cleanly exited,
  // stalling every logout (and therefore the next login, which can't start
  // a fresh instance of this service until the old cgroup is fully empty).
  // killSession() itself only sends SIGTERM and doesn't confirm the child
  // actually exited or escalate -- do that here, in parallel across every
  // open session, bounded so one stuck helper can't block the rest.
  async destroy() {
    this.boxLaunches?.forEach(request => request.reject(new Error("Terminal service stopping")));
    this.boxLaunches?.clear();
    // From here every PTY is being ended BY the shutdown, not by the user. The saved restore descriptors are exactly what the
    // next start must replay, so nothing may rewrite them while (or after) the shells go away: a persist from an exit frame
    // would otherwise save the by-now empty session list and a restart would lose every tab.
    // Writes already queued were requested while the sessions were live: let them finish with that live state first, so the
    // last legitimate change (a tab closed a moment ago) is saved, then freeze the file.
    await Promise.allSettled([...(this.persistQueues?.values() || [])]);
    this.shuttingDown = true;
    await Promise.all([...this.sessions.values()].map(async session => {
      const proc = session.process;
      this.killSession(session);
      if (!proc || proc.killed || proc.exitCode !== null) return;
      await new Promise(resolve => {
        let settled = false;
        const finish = () => { if (settled) return; settled = true; resolve(); };
        proc.once("exit", finish);
        setTimeout(() => { if (!settled) { try { proc.kill("SIGKILL"); } catch {} finish(); } }, 1500);
      });
    }));
  }

  revokeTokensForSession(sessionId) {
    for (const [token, binding] of this.streamTokens.entries()) {
      if (binding.sessionId === sessionId) this.streamTokens.delete(token);
    }
  }

  serializeSession(session) {
    return {
      id: session.id,
      restoreKey: session.restoreKey,
      profile: session.profile,
      shell: session.shell,
      ...(session.boxId ? { boxId: session.boxId } : {}),
      cwd: session.cwd,
      cols: session.cols,
      rows: session.rows,
      title: session.title,
      titleLocked: Boolean(session.titleLocked),
      closeBehavior: session.closeBehavior,
      createdAt: session.createdAt,
      lastActivityAt: session.lastActivityAt,
      exited: session.exited,
      exitCode: session.exitCode,
      shellExitConfirmed: session.shellExitConfirmed === true,
      // programs of this terminal that the kernel ended for lack of memory
      ...(session.endedForMemory ? { endedForMemory: session.endedForMemory } : {})
    };
  }

  async persistState(user) {
    if (this.shuttingDown) return;
    // while a restore is replaying saved descriptors the file still holds the not-yet-restored ones: do not shrink it
    const batch = this.pendingRestore;
    if (batch?.ownerKey === this.ownerKey(user) && batch.expires > Date.now() && batch.claimed.size < batch.descriptors.length) return;
    return this.serializedPersist(this.ownerKey(user), async () => {
      const sessions = this.orderedSessions(user);
      const layout = this.restoreLayout.get(this.ownerKey(user));
      const active = layout?.active && sessions.some(session => session.id === layout.active) ? layout.active : (sessions[0]?.id || null);
      await this.writeState(user, sessions, active);
    });
  }

  async writeState(user, sessions, activeSessionId) {
    // the final guard, inside every queued or direct write: after shutdown began the session list is being emptied by the
    // shutdown itself and must never be serialized over the descriptors the next start replays
    if (this.shuttingDown) return;
    const descriptors = sessions
      .filter(session => session.closeBehavior !== "terminate-on-close")
      .map(session => ({
        restoreKey: session.restoreKey,
        active: session.id === activeSessionId,
        profile: session.profile,
        shell: session.shell,
        cwd: session.cwd,
        cols: session.cols,
        rows: session.rows,
        title: session.title,
        titleLocked: Boolean(session.titleLocked),
        closeBehavior: session.closeBehavior
      }));
    const activeRestoreKey = descriptors.find(item => item.active)?.restoreKey || null;
    await this.atomicJsonWrite(this.statePath(user), { version: 1, activeSessionId, activeRestoreKey, sessions: descriptors }, user);
  }

  statePath(user) {
    return protectedStore("app-state", ["apps", APP_ID, "profiles", "default", "session.json"], { HOME: user.home });
  }

  settingsPath(user) {
    return path.join(user.home, ".config", "appmage", "apps", APP_ID, "settings.json");
  }

  async atomicJsonWrite(filePath, value, user) {
    await fs.promises.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const tempPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    await fs.promises.writeFile(tempPath, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    await fs.promises.rename(tempPath, filePath);
    if (process.getuid?.() === 0) {
      await fs.promises.chown(path.dirname(filePath), Number(user.uid), Number(user.gid)).catch(() => {});
      await fs.promises.chown(filePath, Number(user.uid), Number(user.gid)).catch(() => {});
    }
  }

  buildEnvironment(user, shell, profile) {
    const allowed = ["PATH", "LANG", "LANGUAGE", "LC_ALL", "LC_CTYPE", "TERM_PROGRAM", "SSH_AUTH_SOCK", "DBUS_SESSION_BUS_ADDRESS", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR"];
    const env = {};
    for (const key of allowed) {
      if (process.env[key]) env[key] = String(process.env[key]);
    }
    const runtimeDir = env.XDG_RUNTIME_DIR || `/run/user/${Number(user.uid)}`;
    const result = {
      ...env,
      HOME: user.home,
      USER: user.username,
      LOGNAME: user.username,
      SHELL: shell,
      TERM: "xterm-256color",
      COLORTERM: "truecolor",
      TERM_PROGRAM: "AppMageOS",
      TERM_PROGRAM_VERSION: "1",
      APPMAGE_TERMINAL_PROFILE: profile,
      APPMAGE_TERMINAL_NOTIFICATIONS: "1",
      XDG_RUNTIME_DIR: runtimeDir,
      DBUS_SESSION_BUS_ADDRESS: env.DBUS_SESSION_BUS_ADDRESS || `unix:path=${runtimeDir}/bus`,
      ...(env.CONTAINER_HOST ? { CONTAINER_HOST: env.CONTAINER_HOST } : {}),
      CONTAINERS_STORAGE_CONF: env.CONTAINERS_STORAGE_CONF || path.join(user.home, ".config/containers/storage.conf"),
      PATH: env.PATH || "/usr/local/bin:/usr/bin:/bin"
    };
    if (path.basename(shell) === "bash") {
      const titleCommand = "printf '\\033]0;%s@%s: %s\\007' \"${USER:-shell}\" \"${HOSTNAME%%.*}\" \"${PWD/#$HOME/~}\"";
      result.PROMPT_COMMAND = [titleCommand, KEEP_HISTORY, process.env.PROMPT_COMMAND].filter(Boolean).join(";");
      Object.assign(result, HISTORY_SIZES);
    }
    return result;
  }

  async requireExecutable(file) {
    const absolute = path.resolve(String(file || ""));
    await access(absolute, constants.X_OK);
    if (!(await stat(absolute)).isFile()) throw new Error(`${absolute} is not a file.`);
    return absolute;
  }

  async resolveShell(user, requested) {
    const candidates = [requested, user.shell, "/bin/bash", "/bin/sh"].filter(Boolean);
    for (const candidate of candidates) {
      const absolute = path.resolve(String(candidate));
      try {
        await access(absolute, constants.X_OK);
        const fileStat = await stat(absolute);
        if (fileStat.isFile()) return absolute;
      } catch {}
    }
    throw new Error("No usable login shell is available.");
  }

  async availableProfiles(user) {
    const candidates = [
      { id: "default", label: "Default shell", shell: user.shell || "/bin/sh" },
      { id: "bash", label: "Bash", shell: "/bin/bash" },
      { id: "sh", label: "POSIX shell", shell: "/bin/sh" }
    ];
    const seen = new Set();
    const result = [];
    for (const profile of candidates) {
      if (seen.has(profile.id)) continue;
      try {
        await access(profile.shell, constants.X_OK);
        seen.add(profile.id);
        result.push(profile);
      } catch {}
    }
    return result;
  }

  async profileFor(user, profileId) {
    const profiles = await this.availableProfiles(user);
    return profiles.find(profile => profile.id === profileId)
      || profiles[0]
      || { id: "default", label: "Default shell", shell: "/bin/sh" };
  }

  async resolveCwd(user, requested) {
    const candidates = [requested, user.home].filter(Boolean);
    for (const candidate of candidates) {
      const absolute = path.resolve(String(candidate));
      try {
        const st = await stat(absolute).catch(() => null);
        if (st && st.isDirectory()) return absolute;
      } catch {}
    }
    return "/";
  }

  ownerKey(user) {
    return `unix:${Number(user.uid)}`;
  }

  assertUser(user) {
    if (!user?.username || !Number.isInteger(Number(user.uid)) || Number(user.uid) < 0) {
      throw new Error("Authenticated Unix user context is required.");
    }
  }

  safeId(value, fallback) {
    const safe = String(value || "").replace(/[^a-zA-Z0-9_.-]/g, "").slice(0, 64);
    return safe || fallback;
  }

  clampDimension(value, fallback, min, max) {
    const number = Number(value);
    return Number.isFinite(number) ? Math.max(min, Math.min(max, Math.round(number))) : fallback;
  }

  appendBounded(current, chunk, maxBytes) {
    let result = `${current}${chunk}`;
    if (Buffer.byteLength(result, "utf8") <= maxBytes) return result;
    result = result.slice(Math.max(0, result.length - maxBytes));
    while (Buffer.byteLength(result, "utf8") > maxBytes) result = result.slice(1024);
    return result;
  }
}
