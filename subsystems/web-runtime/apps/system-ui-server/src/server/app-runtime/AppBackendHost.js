// Runs installed (external) apps' backends, each in its own sandboxed,
// socket-activated systemd user service, and talks to them over the per-app socket protocol
// (packages/app-sdk/sandbox/protocol.js).
//
// - Start: on first use the host creates `appmage-app-<id>.socket` + `.service` (systemd-run);
//   systemd starts the backend when the host connects and passes it the listening socket (fd 3).
// - Keep-warm: the host keeps its connection for `keepWarmMs` after the last call (and while the
//   backend reports busy work); the backend stops itself `idleMs` after its last connection
//   closes. The next call starts it again through the socket (cold start).
// - Sandbox: AppSandbox.js, the one definition of what a backend can see and use.
// - Every app request (os.call, notify, secrets, session) goes to `onRequest`, which applies the
//   app's permissions; the host itself grants nothing.
import { execFile } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { PROTOCOL_VERSION, FrameDecoder, encodeFrame, errorPayload } from "../../../../../packages/app-sdk/sandbox/protocol.js";
import { validateInput } from "./AppCommands.js";
import { SANDBOX_REVISION, SANDBOX_SDK_ROOT, backendRuntime, sandboxArgs, unitName } from "./AppSandbox.js";
import { childEnvironment } from "../../../../user-session-server/src/runtime-kit/ChildEnvironment.js";
import { idPath } from "../../../../user-session-server/src/runtime-kit/PlainId.js";

export const MAX_RESULT_BYTES = 256 * 1024;

const problem = (code, message, extra = {}) => Object.assign(new Error(message), { code, ...extra });

/** Whether the app holds (declared and was granted) a permission. */
export function holds(app, permission) {
  const declared = Array.isArray(app.manifest?.permissions) && app.manifest.permissions.some((p) => String(p).split(":")[0] === permission);
  return declared && Array.isArray(app.grants) && app.grants.some((g) => String(g).split(":")[0] === permission);
}

function defaultExec(file, args) {
  return new Promise((resolve) => {
    execFile(file, args, { env: childEnvironment(), timeout: 15_000 }, (error, stdout, stderr) => resolve({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout: String(stdout), stderr: String(stderr) }));
  });
}

/** A timeout that stands still while a question to the person is open. */
function pausableTimer(fn, ms) {
  let left = ms, since = 0, timer = null;
  const run = () => { if (timer) return; since = Date.now(); timer = setTimeout(fn, left); };
  const halt = () => { if (!timer) return; clearTimeout(timer); timer = null; left = Math.max(0, left - (Date.now() - since)); };
  run();
  return { pause: halt, resume: run, stop: halt };
}

class BackendConnection {
  constructor(host, app, socket, key) {
    this.host = host;
    this.app = app;
    this.key = key;
    this.socket = socket;
    this.pending = new Map();
    this.topics = new Set();
    this.nextId = 1;
    this.closed = false;
    this.readyWaiter = null;
    this.decoder = new FrameDecoder((frame) => this.onFrame(frame));
    socket.on("data", (chunk) => {
      try { this.decoder.push(chunk); } catch (error) { host.log?.warn?.("AppBackendHost: bad frame", { app: app.id, error: error.message }); socket.destroy(); }
    });
    socket.on("error", () => {});
    socket.on("close", () => this.onClose());
  }

  send(frame) {
    if (!this.closed) this.socket.write(encodeFrame(frame));
  }

  hello(timeoutMs) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(problem("APP_NOT_RESPONDING", `${this.app.id}'s backend did not start in ${timeoutMs} ms.`)), timeoutMs);
      this.readyWaiter = { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } };
      this.send({ t: "hello", v: PROTOCOL_VERSION, appId: this.app.id, version: this.app.version });
    });
  }

  call(command, input, caller, { timeoutMs, signal }) {
    const id = `h${this.nextId++}`;
    return new Promise((resolve, reject) => {
      const finish = () => { timer.stop(); signal?.removeEventListener?.("abort", abort); this.pending.delete(id); this.host._settled(this); };
      const timer = pausableTimer(() => { finish(); this.send({ t: "cancel", id }); reject(problem("REQUEST_TIMEOUT", `${this.app.id} did not answer within ${timeoutMs} ms; it may still be working.`)); }, timeoutMs);
      if (this.host.questions.has(this.app.id)) timer.pause();
      const abort = () => { finish(); this.send({ t: "cancel", id }); reject(problem("REQUEST_CANCELLED", "Cancelled.")); };
      signal?.addEventListener?.("abort", abort, { once: true });
      this.pending.set(id, { timer, resolve: (v) => { finish(); resolve(v); }, reject: (e) => { finish(); reject(e); } });
      this.send({ t: "call", id, command, input, caller });
    });
  }

  onFrame(frame) {
    if (frame.t === "ready") {
      this.topics = new Set(Array.isArray(frame.topics) ? frame.topics.map(String) : []);
      this.commands = Array.isArray(frame.commands) ? frame.commands.map(String) : [];
      this.readyWaiter?.resolve(frame);
      this.readyWaiter = null;
      return;
    }
    if (frame.t === "subscribe") { this.topics = new Set(Array.isArray(frame.topics) ? frame.topics.map(String).slice(0, 32) : []); return; }
    if (frame.t === "reply") {
      if (frame.id === null && this.readyWaiter) { this.readyWaiter.reject(problem(frame.error?.code || "APP_REFUSED", frame.error?.message || "Refused")); this.readyWaiter = null; return; }
      const pending = this.pending.get(frame.id);
      if (!pending) return;
      if (frame.ok) pending.resolve(frame.result);
      else pending.reject(problem(String(frame.error?.code || "APP_ERROR").slice(0, 64), String(frame.error?.message || "The app failed.").slice(0, 2000), { fromApp: true }));
      return;
    }
    if (frame.t === "request") this.host._appRequest(this, frame);
  }

  onClose() {
    if (this.closed) return;
    this.closed = true;
    this.readyWaiter?.reject(problem("APP_NOT_RESPONDING", `${this.app.id}'s backend closed the connection (see its log: journalctl --user -u ${unitName(this.app.id)}).`));
    for (const pending of this.pending.values()) pending.reject(problem("APP_STOPPED", `${this.app.id}'s backend stopped before it answered.`));
    this.pending.clear();
    this.host._closed(this);
  }

  /** The host lets go of the backend, which then stops by itself after its idle time. */
  close() {
    this.closedByHost = true;
    this.socket.end();
    this.socket.destroy();
  }
}

export class AppBackendHost {
  /**
   * @param {object} deps
   * @param {(id: string) => Promise<object|null>} deps.resolveApp  installed app record (InstalledApps.resolveInstalledApp)
   * @param {(app, op, args, ctx) => Promise<any>} deps.onRequest     answers app requests under its permissions
   * @param {string} deps.runtimeDir   $XDG_RUNTIME_DIR (sockets) ; deps.stateDir: where last-run versions are kept
   */
  constructor({ resolveApp, onRequest = async () => { throw problem("NOT_ALLOWED", "Not available."); }, runtimeDir, stateDir, exec = defaultExec,
    connect = (socketPath) => net.createConnection(socketPath), keepWarmMs = 20_000, idleMs = 60_000, startTimeoutMs = 8_000, callTimeoutMs = 30_000,
    sdkRoot = SANDBOX_SDK_ROOT, runtime = backendRuntime(), onBackendClosed = () => {}, onBackendStopped = () => {}, log = null }) {
    Object.assign(this, { resolveApp, onRequest, runtimeDir, stateDir, exec, connect, keepWarmMs, idleMs, startTimeoutMs, callTimeoutMs, sdkRoot, runtime, onBackendClosed, onBackendStopped, log });
    this.units = new Map();        // id -> key of the unit created for this version/profile
    this.connections = new Map();  // id -> BackendConnection
    this.opening = new Map();      // id -> Promise<BackendConnection> (single flight)
    this.keepWarm = new Map();     // id -> timer
    this.busy = new Map();         // id -> Set of session activity ids
    this.questions = new Map();    // id -> how many questions about the app are open
    this.stopping = new Map();     // id -> timer: its connection is closed, it stops when idle
  }

  // Its own runtime folder: nothing else creates or clears it (another tool clearing
  // $XDG_RUNTIME_DIR/appmage once removed a live socket under its active unit).
  socketPath(id) { return idPath(path.join(this.runtimeDir, "appmage-app-backends"), id, ".sock"); }

  // The unit is set up again when the version, its folder or the sandbox itself changes (an OS
  // update). What the person allows is not part of it: the host checks that on every request.
  static key(app) { return `${app.version}:${SANDBOX_REVISION}:${app.root}`; }

  /** Runs a declared backend command. Returns { result, timing: { ms, connection: "new"|"pooled" }, risk }
   *  (risk: the command's declared risk; anything but "read" changes the app's data). */
  async call(appId, command, input = {}, { caller = null, signal, timeoutMs = this.callTimeoutMs } = {}) {
    const started = Date.now();
    const app = await this.resolveApp(appId);
    if (!app) throw problem("NOT_FOUND", `No installed app "${appId}".`);
    if (app.disabled) throw problem("APP_DISABLED", `"${app.manifest.name}" is turned off.`);
    if (app.manifest.kind !== "app" || app.manifest.backend?.mode !== "proxy") throw problem("NO_BACKEND", `"${app.manifest.name}" has no backend.`);
    const declared = (app.manifest.commands || []).find((c) => c.id === command);
    if (!declared) throw problem("UNKNOWN_COMMAND", `"${app.manifest.name}" declares no command "${command}". Its commands: ${(app.manifest.commands || []).map((c) => c.id).join(", ") || "none"}.`);
    if (declared.handler !== "backend") throw problem("NOT_WINDOWLESS", `"${command}" is a UI command of "${app.manifest.name}": it runs in the app's window.`);
    const problems = validateInput(declared.input || { type: "object", additionalProperties: false, properties: {} }, input ?? {});
    if (problems.length) throw problem("INVALID_COMMAND_INPUT", `Input for ${appId} ${command}: ${problems.slice(0, 8).join(" ")}`, { problems });
    const pooled = this.connections.get(appId);
    const connection = await this.#connection(app);
    clearTimeout(this.keepWarm.get(appId));
    const result = await connection.call(command, input ?? {}, caller, { timeoutMs, signal });
    const size = Buffer.byteLength(JSON.stringify(result ?? null), "utf8");
    if (size > MAX_RESULT_BYTES) throw problem("RESULT_TOO_LARGE", `${appId} ${command} answered ${size} bytes (at most ${MAX_RESULT_BYTES}).`);
    return { result: result ?? null, timing: { ms: Date.now() - started, connection: pooled === connection ? "pooled" : "new" }, risk: declared.risk || "local-write" };
  }

  /** Sends an OS event to the running backends that subscribed to it and may have it (`allowed(app)`). */
  broadcast(topic, data, allowed = () => true) {
    let sent = 0;
    for (const connection of this.connections.values()) {
      if (connection.topics.has(topic) && allowed(connection.app)) { connection.send({ t: "event", topic, data }); sent += 1; }
    }
    return sent;
  }

  /** A question about the app is shown (or answered): its calls' time stands still meanwhile. */
  question(appId, open) {
    const count = (this.questions.get(appId) || 0) + (open ? 1 : -1);
    if (count > 0) this.questions.set(appId, count); else this.questions.delete(appId);
    for (const { timer } of this.connections.get(appId)?.pending.values() || []) { if (count > 0) timer.pause(); else timer.resume(); }
  }

  /** Running state for status views and the Assistant. */
  status() {
    return [...this.units.keys()].map((id) => ({ id, unit: unitName(id), connected: this.connections.has(id), busy: this.busy.get(id)?.size || 0,
      subscribed: [...(this.connections.get(id)?.topics || [])] }));
  }

  /** Stops the backend now (its socket stays, so the next call starts it again unless `remove`). */
  async stop(appId, { remove = false } = {}) {
    clearTimeout(this.keepWarm.get(appId));
    this.keepWarm.delete(appId);
    this.connections.get(appId)?.close();
    const unit = unitName(appId);
    const units = remove ? [`${unit}.socket`, `${unit}.service`] : [`${unit}.service`];
    await this.exec("systemctl", ["--user", "stop", ...units]);
    this.#stopped(appId);
    if (remove) {
      await this.exec("systemctl", ["--user", "reset-failed", `${unit}.socket`, `${unit}.service`]);
      this.units.delete(appId);
      await rm(this.socketPath(appId), { force: true });
      if (this.stateDir) await rm(idPath(this.stateDir, appId, ".json"), { force: true });
    }
    return { stopped: appId, removed: remove };
  }

  /** Uninstall/update: removes the units so nothing of the old version can start again. */
  remove(appId) { return this.stop(appId, { remove: true }); }

  // ---- internals ---------------------------------------------------------------------------

  /** The backend's process is gone (or goes by itself in `afterMs`, unless it is used again). */
  #stopped(appId, afterMs = 0) {
    clearTimeout(this.stopping.get(appId));
    this.stopping.delete(appId);
    if (!afterMs) { this.onBackendStopped(appId); return; }
    const timer = setTimeout(() => this.#stopped(appId), afterMs);
    timer.unref?.();
    this.stopping.set(appId, timer);
  }

  async #connection(app) {
    const existing = this.connections.get(app.id);
    const key = AppBackendHost.key(app);
    if (existing && !existing.closed && existing.key === key) return existing;
    if (existing) { existing.close(); this.connections.delete(app.id); }
    if (!this.opening.has(app.id)) {
      const opening = this.#open(app, key).finally(() => this.opening.delete(app.id));
      this.opening.set(app.id, opening);
    }
    return this.opening.get(app.id);
  }

  async #open(app, key) {
    await this.#ensureUnit(app, key);
    let connection;
    try {
      connection = await this.#dial(app, key);
    } catch (error) {
      if (!["ENOENT", "ECONNREFUSED"].includes(error.code)) throw error;
      // The unit or its socket file is gone (a user manager restart, a cleared folder): set
      // it up again once, whatever systemd still reports.
      this.units.delete(app.id);
      await this.#ensureUnit(app, key, { force: true });
      connection = await this.#dial(app, key);
    }
    await connection.hello(this.startTimeoutMs);
    clearTimeout(this.stopping.get(app.id));
    this.stopping.delete(app.id);
    this.connections.set(app.id, connection);
    await this.#migrateIfUpdated(app, connection);
    return connection;
  }

  #dial(app, key) {
    return new Promise((resolve, reject) => {
      const socket = this.connect(this.socketPath(app.id));
      const onError = (error) => { socket.removeListener("connect", onConnect); reject(error); };
      const onConnect = () => { socket.removeListener("error", onError); resolve(new BackendConnection(this, app, socket, key)); };
      socket.once("error", onError);
      socket.once("connect", onConnect);
    });
  }

  async #ensureUnit(app, key, { force = false } = {}) {
    if (!force && this.units.get(app.id) === key) return;
    const unit = unitName(app.id);
    const description = `AppMageOS app ${app.id} ${key}`;
    const current = await this.exec("systemctl", ["--user", "show", `${unit}.socket`, "--property=Description,ActiveState", "--value"]);
    const [currentDescription, activeState] = current.stdout.split("\n");
    if (!force && current.code === 0 && currentDescription === description && activeState === "active") { this.units.set(app.id, key); return; }
    await this.exec("systemctl", ["--user", "stop", `${unit}.socket`, `${unit}.service`]);
    this.#stopped(app.id);
    await this.exec("systemctl", ["--user", "reset-failed", `${unit}.socket`, `${unit}.service`]);
    const socketPath = this.socketPath(app.id);
    await mkdir(path.dirname(socketPath), { recursive: true, mode: 0o700 });
    await rm(socketPath, { force: true });
    await mkdir(app.dataFolder, { recursive: true, mode: 0o700 });
    const run = await this.exec("systemd-run", sandboxArgs(app, { socketPath, sdkRoot: this.sdkRoot, runtime: this.runtime, idleMs: this.idleMs, description }));
    if (run.code !== 0) throw problem("APP_START_FAILED", `Could not set up ${app.id}'s backend: ${run.stderr.trim().slice(0, 400) || `systemd-run exited ${run.code}`}`);
    this.units.set(app.id, key);
    this.log?.info?.("AppBackendHost: backend socket ready", { app: app.id, version: app.version });
  }

  async #migrateIfUpdated(app, connection) {
    if (!this.stateDir) return;
    const file = path.join(this.stateDir, `${app.id}.json`);
    const last = await readFile(file, "utf8").then(JSON.parse).catch(() => null);
    if (last?.version === app.version) return;
    if (last) connection.send({ t: "event", topic: "lifecycle", data: { phase: "migrate-data", from: last.version, to: app.version } });
    await mkdir(this.stateDir, { recursive: true, mode: 0o700 });
    await writeFile(file, JSON.stringify({ version: app.version, at: new Date().toISOString() }), { mode: 0o600 });
  }

  _settled(connection) {
    if (connection.pending.size || this.busy.get(connection.app.id)?.size) return;
    clearTimeout(this.keepWarm.get(connection.app.id));
    const timer = setTimeout(() => {
      if (!connection.pending.size && !this.busy.get(connection.app.id)?.size) connection.close();
    }, this.keepWarmMs);
    timer.unref?.();
    this.keepWarm.set(connection.app.id, timer);
  }

  _closed(connection) {
    if (this.connections.get(connection.app.id) === connection) this.connections.delete(connection.app.id);
    clearTimeout(this.keepWarm.get(connection.app.id));
    const busy = this.busy.get(connection.app.id);
    this.busy.delete(connection.app.id);
    this.onBackendClosed(connection.app, { busy: [...(busy || [])] });
    // Closed by the backend: it ended. Closed by the host: it ends after its idle time.
    if (!this.connections.has(connection.app.id)) this.#stopped(connection.app.id, connection.closedByHost ? this.idleMs : 0);
  }

  async _appRequest(connection, frame) {
    const reply = (ok, value) => connection.send({ t: "reply", id: frame.id, ok, ...(ok ? { result: value ?? null } : { error: errorPayload(value, "REFUSED") }) });
    try {
      const op = String(frame.op || "");
      const result = await this.onRequest(connection.app, op, frame.args || {}, {
        trackBusy: (activityId, on) => {
          const set = this.busy.get(connection.app.id) || new Set();
          if (on) set.add(activityId); else set.delete(activityId);
          this.busy.set(connection.app.id, set);
          if (on) clearTimeout(this.keepWarm.get(connection.app.id)); else this._settled(connection);
        },
      });
      reply(true, result);
    } catch (error) {
      reply(false, error);
    }
  }
}
