import os from "node:os";
import { SessionServer } from "./SessionServer.js";
import { ServiceRegistry } from "./ServiceRegistry.js";
import { RawTransportServer } from "./RawTransportServer.js";
import { dirname, join } from "node:path";
import { registerAllServices } from "./services.js";
import { Logger } from "../runtime-kit/index.js";

const log = Logger.getLogger("os-core", "SessionMain");
const SAFE_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/i;

/**
 * The trust level the gateway sets for an installed app's app-scoped token (AppOrigins.js); absent
 * for system callers. RPCs of an installed app are decided by PermissionGate from this trust; its
 * wildcard `permissions` (inbound events such as terminal input) are empty.
 */
function externalTrust(value) {
  if (value === undefined || value === null || value === "") return null;
  if (!["local", "store", "side-loaded"].includes(value)) throw new Error("Invalid application trust");
  return value;
}

export function parseSessionArgs(argv = process.argv.slice(2), env = process.env) {
  const unixArgument = argv.find(value => value.startsWith("--unix="));
  return {
    socketPath: unixArgument?.slice("--unix=".length) || env.APPMAGE_SESSION_SOCKET || `${env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() || 0}`}/appmage/runtime.sock`,
    transportSocketPath: env.APPMAGE_TRANSPORT_SOCKET,
  };
}

export function authenticateGatewayRequest(request) {
  const uid = request.headers.get("x-appmage-uid");
  if (!uid || !/^(0|[1-9][0-9]{0,9})$/.test(uid)) throw new Error("Trusted gateway identity is required");
  if (process.getuid && Number(uid) !== process.getuid()) throw new Error("Gateway identity does not match runtime owner");
  const appId = request.headers.get("x-appmage-app-id") || "user-session-server";
  if (!SAFE_ID.test(appId)) throw new Error("Invalid application identity");
  const trust = externalTrust(request.headers.get("x-appmage-trust"));
  const current = os.userInfo();
  const isGreeter = current.username === "greeter";
  const permissions = isGreeter ? [
    "AuthRpc.authenticate",
    "AuthRpc.issueGreetdSessionToken",
    "AuthRpc.unlock",
    "WallpaperRpc.getWallpapers",
    "DesktopSessionRpc.getSessionState",
    "DesktopSessionRpc.requestAction",
    "OSConfigurationRpc.getGreeterSettings",
    "OSConfigurationRpc.getLoginUsers",
    "DesktopWindowRpc.triggerShortcut",
    "DesktopWindowRpc.switchWorkspace",
    "NotificationRpc.receiveNotification",
    "DesktopWindowRpc.updateTrayItems",
    "DesktopWindowRpc.interactWithTrayItem",
    "DesktopWindowRpc.setSuperKeyState",
    "DesktopWindowRpc.getTrayMenu"
  ] : trust ? [] : ["*"];
  const osUser = {
    userId: `unix:${uid}`, username: request.headers.get("x-appmage-user") || current.username,
    uid: Number(uid), gid: current.gid, home: current.homedir, shell: current.shell,
    roles: isGreeter ? ["os:greeter"] : ["os:user"],
  };
  return {
    userId: osUser.userId, appId, osUser, user: osUser, session: { userId: osUser.userId, user: osUser },
    permissions,
    ...(trust ? { trust } : {}),
  };
}

export function authenticateGatewayIdentity(identity) {
  const uid = String(identity?.uid ?? "");
  if (!/^(0|[1-9][0-9]{0,9})$/.test(uid) || (process.getuid && Number(uid) !== process.getuid())) throw new Error("Gateway identity does not match runtime owner");
  const appId = identity?.appId || "user-session-server";
  if (!SAFE_ID.test(appId)) throw new Error("Invalid application identity");
  const trust = externalTrust(identity?.trust);
  const current = os.userInfo();
  const isGreeter = current.username === "greeter";
  const permissions = isGreeter ? [
    "AuthRpc.authenticate",
    "AuthRpc.issueGreetdSessionToken",
    "AuthRpc.unlock",
    "WallpaperRpc.getWallpapers",
    "DesktopSessionRpc.getSessionState",
    "DesktopSessionRpc.requestAction",
    "OSConfigurationRpc.getGreeterSettings",
    "OSConfigurationRpc.getLoginUsers",
    "DesktopWindowRpc.triggerShortcut",
    "DesktopWindowRpc.switchWorkspace",
    "NotificationRpc.receiveNotification",
    "DesktopWindowRpc.updateTrayItems",
    "DesktopWindowRpc.interactWithTrayItem",
    "DesktopWindowRpc.setSuperKeyState",
    "DesktopWindowRpc.getTrayMenu"
  ] : trust ? [] : ["*"];
  const osUser = { userId: `unix:${uid}`, username: identity.user || current.username, uid: Number(uid), gid: current.gid, home: current.homedir, shell: current.shell, roles: isGreeter ? ["os:greeter"] : ["os:user"] };
  return { userId: osUser.userId, appId, osUser, user: osUser, session: { userId: osUser.userId, user: osUser }, permissions, ...(trust ? { trust } : {}) };
}

/** Client-to-server events a session accepts; any other inbound topic is EVENT_NOT_ALLOWED. */
export const INBOUND_EVENTS = Object.freeze({
  "audio_in": { schema: audioInValidator },
  "terminal:input": { permission: "terminal:stream", schema: terminalInput },
  "terminal:resize": { permission: "terminal:stream", schema: terminalResize },
  "terminal:detach": { permission: "terminal:stream", schema: terminalToken },
  "forward-panel-click": {},
  "boot:mark": { schema: (v) => v !== null && typeof v === "object" && typeof v.name === "string" && v.name.length <= 64 },
  "ui-controller:register": { schema: uiControllerRegistration },
  "ui-controller:result": { schema: uiControllerResult },
  "browser-controller:register": { schema: browserControllerSnapshot },
  "browser-controller:update": { schema: browserControllerSnapshot },
  "browser-controller:result": { schema: browserControllerResult },
  // Experience Runtime Bridge (Phase 1B) -- client(desktop page)->server
  // inbound events were silently rejected with EVENT_NOT_ALLOWED before
  // this: #handleInboundEvent requires every inbound topic to be listed
  // here, a fact not obvious from ExperienceRuntimeService/
  // ExperienceRuntimeBridge.js alone. See project/docs/architecture/
  // research/experience-host-shared-shell-hosting-model.md for context.
  "experience:event": { schema: experienceEventValidator },
  "experience:invoke:response": { schema: experienceInvokeResponseValidator },
  // The magnifier follows the text caret. First-party surfaces ask whether it is on
  // and report their caret (system-ui-server client/core/CaretFollow.js -> server
  // desktop/CaretFollow.js). Unlisted, both were rejected with EVENT_NOT_ALLOWED and the
  // magnifier never moved (found live 2026-12-07).
  "a11y:caret-follow:query": {},
  "a11y:caret": { schema: caretReport },
});

export async function createSessionRuntime(options = {}) {
  const args = parseSessionArgs(options.argv, options.env);
  const registry = options.registry || new ServiceRegistry();
  if (!options.registry) {
    await registerAllServices(registry);
  }
  return new SessionServer({
    socketPath: options.socketPath || args.socketPath,
    authenticate: options.authenticate || authenticateGatewayRequest,
    // The identity a job started by a wake source (no window) runs as.
    ownerIdentity: options.ownerIdentity || (() => authenticateGatewayIdentity({ uid: process.getuid?.() ?? 0, appId: "user-session-server" })),
    registry,
    logger: options.logger || Logger.getLogger("os-core", "SessionServer"),
    inboundEvents: options.inboundEvents || INBOUND_EVENTS,
  });
}

/** A caret report: {rect: {x, y, width, height}, viewport?: {width, height}, refocus?: boolean}, finite numbers. */
export function caretReport(value) {
  const n = (v) => typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= 100_000;
  const r = value?.rect;
  if (!r || ![r.x, r.y, r.width, r.height].every(n)) return false;
  if (value.refocus !== undefined && typeof value.refocus !== "boolean") return false;
  const vp = value.viewport;
  return vp === undefined || vp === null || (n(vp.width) && n(vp.height));
}

function experienceEventValidator(value) {
  return typeof value?.event === "string" && value.event.length <= 200;
}
function experienceInvokeResponseValidator(value) {
  return typeof value?.correlationId === "string" && value.correlationId.length <= 200 && typeof value?.ok === "boolean";
}


function audioInValidator(value) {
  return typeof value === "string" || (value !== null && typeof value === "object") || Buffer.isBuffer(value) || value instanceof ArrayBuffer || ArrayBuffer.isView(value);
}
function terminalToken(value) { return typeof value?.streamToken === "string" && value.streamToken.length <= 256; }
function terminalInput(value) { return terminalToken(value) && typeof value.data === "string" && value.data.length <= 256 * 1024; }
function terminalResize(value) {
  return terminalToken(value) && Number.isInteger(value.cols) && value.cols >= 1 && value.cols <= 1000 && Number.isInteger(value.rows) && value.rows >= 1 && value.rows <= 1000;
}

function uiControllerRegistration(value) {
  return typeof value?.surface === "string" && value.surface.length >= 1 && value.surface.length <= 128
    && typeof value?.instanceId === "string" && value.instanceId.length >= 1 && value.instanceId.length <= 128
    && (value.capabilities === undefined || Array.isArray(value.capabilities));
}

function uiControllerResult(value) {
  return typeof value?.requestId === "string" && value.requestId.length <= 128
    && typeof value?.ok === "boolean" && Array.isArray(value?.results) && value.results.length <= 200
    && (value.error === undefined || typeof value.error === "string");
}

export function browserControllerSnapshot(value) {
  if (value?.controllerProof !== undefined && (typeof value.controllerProof !== "string" || !/^[a-f0-9-]{36}$/.test(value.controllerProof))) return false;
  if (typeof value?.windowInstanceId !== "string" || value.windowInstanceId.length < 1 || value.windowInstanceId.length > 128) return false;
  if (value.activeTabId !== null && value.activeTabId !== undefined && (typeof value.activeTabId !== "string" || value.activeTabId.length > 128)) return false;
  if (!Array.isArray(value.tabs) || value.tabs.length > 256) return false;
  return value.tabs.every(tab => typeof tab?.id === "string" && tab.id.length >= 1 && tab.id.length <= 128
    && (tab.title === undefined || (typeof tab.title === "string" && tab.title.length <= 4096))
    && (tab.url === undefined || (typeof tab.url === "string" && tab.url.length <= 32 * 1024)));
}

export function browserControllerResult(value) {
  return typeof value?.requestId === "string" && value.requestId.length >= 1 && value.requestId.length <= 128
    && typeof value?.ok === "boolean"
    && (value.error === undefined || typeof value.error?.message === "string");
}

if (import.meta.main) {
  // A single stray async error (a dead-socket write, a slow RPC to a
  // not-yet-initialized service, a background sync failure) must NOT take
  // down the whole per-user session -- that turns into a systemd crash-loop
  // where every shell reconnect restarts the process and the desktop never
  // settles. Log and keep running.
  process.on("uncaughtException", (err) => {
    log.error("uncaughtException (kept alive)", { error: err?.message, stack: err?.stack });
  });
  process.on("unhandledRejection", (reason) => {
    log.error("unhandledRejection (kept alive)", { reason: reason?.message || String(reason), stack: reason?.stack });
  });

  const runtime = await createSessionRuntime();
  await runtime.listen();
  const args = parseSessionArgs();
  const raw = new RawTransportServer({
    socketPath: args.transportSocketPath || join(dirname(runtime.socketPath), "transport.sock"),
    sessionServer: runtime,
    authenticateIdentity: authenticateGatewayIdentity,
  });
  await raw.listen();
  log.info(`AppMageOS session runtime listening on ${runtime.socketPath}`);
  // Hard cap on top of ServiceRegistry.destroy()'s own per-service timeout
  // guard: this is the last line of defense against process.exit(0) never
  // running (systemd's SIGKILL after its stop-sigterm timeout was the
  // actual failure mode observed live 2026-09-02 -- a ~15s stall on every
  // logout that also blocked the NEXT login, since systemd won't start a
  // fresh user-session-server@1000.service instance until this one fully
  // stops). Covers raw.stop() or anything in runtime.stop() outside
  // ServiceRegistry.destroy() misbehaving the same way.
  let stopping = false;
  const stop = async (signal) => {
    // DIAGNOSTIC (2026-09-02): confirming the handler actually fires under a
    // real `systemctl stop`/logout, not just a direct `kill -TERM <pid>` --
    // a live logout still hit the full 15s systemd stop-sigterm timeout
    // after this file's timeout-guard fix was deployed, which shouldn't be
    // possible if this function runs at all (worst case is the 5s race
    // below). If this log line is missing from a hung shutdown, the signal
    // itself never reached this handler; if present, the hang is somewhere
    // inside raw.stop()/Promise.race despite the guard.
    log.warn(`SIGTERM/SIGINT handler invoked (signal=${signal}), stopping=${stopping}`);
    if (stopping) return; // signal can arrive twice (SIGTERM then SIGKILL-adjacent SIGINT); avoid double teardown racing itself
    stopping = true;
    raw.stop();
    await Promise.race([
      runtime.stop(),
      new Promise(resolve => setTimeout(resolve, 5000)),
    ]);
    log.warn("Shutdown complete, exiting.");
    process.exit(0);
  };
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("SIGINT", () => stop("SIGINT"));
}
