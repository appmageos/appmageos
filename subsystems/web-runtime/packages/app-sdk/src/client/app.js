// The front-end SDK of an installed (external) app (app-spec §11):
// framework-free, served by the gateway on the app's own origin at /app-sdk/app.
//
//   import { appmage } from "/app-sdk/app";
//   const total = await appmage.backend.call("add-water", { ml: 250 });   // its backend command
//   const s = await appmage.rpc("OSConfigurationRpc.getSettings", { name: "appearance" }); // gated
//   appmage.commands.register("show-today", async (input) => { ...; return { shown: true }; });
//   appmage.on("lifecycle", ({ phase }) => { if (phase === "before-close") save(); });
//   appmage.on("appearance", ({ scheme }) => ...);    // light/dark changes
//   const picked = await appmage.files.pick({ filters: [".txt"] });  // only what the person picks
//   appmage.on("locale", ({ language }) => ...);
//   appmage.on("theme", ({ mode, tokens }) => ...);  // the OS look, applied as --os-* CSS variables
//   appmage.on("network", ({ online, state, captivePortalUrl }) => ...);  // the OS's one connectivity
//                                                    // signal; "unknown" counts as online
//   appmage.on("data-changed", ({ version }) => reload());  // a backend command changed its data
//                                                    // (the Assistant's, another window's); the app shell reloads by itself
//
// Most apps use the app shell on top of this (/app-sdk/app-shell): the same window chrome,
// controls, tabs, menu, dialogs, i18n and command/state helpers as the built-in apps.
//
// Calls go to this origin's /rpc with the app's HttpOnly app-scoped cookie (set by the gateway),
// so the OS sees the app's own identity and permissions; nothing here can widen them.
const REFRESH_MS = 10 * 60 * 1000;
let nextId = 1;
let appIdPromise = null;
const listeners = new Map();
const frontCommands = new Map();
const frontStates = new Map();
// The newest data version this window has (its own backend calls report it; see watchChanges).
let seenVersion = null;
let watching = false;

const noteVersion = (version) => {
  if (!Number.isFinite(version)) return false;
  const newer = seenVersion !== null && version > seenVersion;
  if (seenVersion === null || version > seenVersion) seenVersion = version;
  return newer;
};

class AppMageError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function emit(topic, data) {
  for (const handler of listeners.get(topic) || []) {
    try { handler(data); } catch (error) { setTimeout(() => { throw error; }); }
  }
}

/** keepalive: the call is still delivered when the page is going away. */
async function rpc(method, params = {}, { keepalive = false } = {}) {
  const response = await fetch("/rpc", {
    method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, ...(keepalive ? { keepalive } : {}),
    body: JSON.stringify({ v: 1, type: "request", id: nextId++, method, params }),
  });
  const body = await response.json().catch(() => null);
  if (!body) throw new AppMageError("NETWORK", `${method}: HTTP ${response.status}`);
  if (body.type === "error") throw new AppMageError(body.error?.code || "ERROR", body.error?.message || `${method} failed`);
  const result = body.result;
  if (result && result.ok === false) throw new AppMageError(result.code || "FAILED", result.error || `${method} failed`);
  return result;
}

function appId() {
  appIdPromise ||= (async () => {
    const meta = document.querySelector('meta[name="appmage-app-id"]')?.content;
    if (meta) return meta;
    const manifest = await fetch("/app.json", { credentials: "same-origin" }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    if (manifest?.id) return manifest.id;
    throw new AppMageError("NO_APP_ID", "Add <meta name=\"appmage-app-id\" content=\"<your app id>\"> to the page.");
  })();
  return appIdPromise;
}

const scheme = () => (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");

function watchPlatform() {
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => emit("appearance", { scheme: scheme() }));
  matchMedia("(prefers-reduced-motion: reduce)").addEventListener("change", (e) => emit("accessibility", { reducedMotion: e.matches }));
  addEventListener("languagechange", () => emit("locale", { language: navigator.language, languages: [...navigator.languages] }));
  document.addEventListener("visibilitychange", () => emit("lifecycle", { phase: document.hidden ? "hidden" : "shown" }));
  addEventListener("focus", () => emit("lifecycle", { phase: "focused" }));
  addEventListener("pagehide", () => emit("lifecycle", { phase: "before-close" }));
  addEventListener("freeze", () => emit("lifecycle", { phase: "suspended" }));
  addEventListener("resume", () => emit("lifecycle", { phase: "resumed" }));
  // The app-scoped cookie is short-lived; keep it fresh while the app is open.
  setInterval(() => { fetch("/api/session/refresh", { method: "POST", credentials: "same-origin" }).catch(() => {}); }, REFRESH_MS);
}

export const appmage = Object.freeze({
  version: 1,
  rpc,
  appId,
  get scheme() { return scheme(); },
  get language() { return navigator.language; },
  backend: Object.freeze({
    /** Runs one of this app's backend commands (declared in app.json, handler "backend"). */
    async call(command, input = {}) {
      const result = await rpc("AppBackendRpc.runCommand", { appId: await appId(), command, input });
      // Its own change: the window that ran it redraws itself, so the watch does not report it again.
      noteVersion(result.dataVersion);
      return result.result;
    },
  }),
  // Files (picker + folder grants): what the person picks in the
  // system picker, folders granted as files.read:<folder> / files.readwrite:<folder> in app.json
  // (asked at first use), and the app's own data folder. Anything else is refused by the OS.
  files: Object.freeze({
    /** The system file picker. { mode: "open-file"|"open-folder"|"save-file", multiSelect, filters: [".txt"], title, writable }
     *  -> { paths, path, remembered }, or null when the person cancels. */
    pick: (options = {}) => rpc("FileManagerRpc.pickFiles", options),
    async read(filePath, { encoding = "utf8" } = {}) { return (await rpc("FileManagerRpc.readFile", { filePath, encoding })).content; },
    write: (filePath, content, { encoding = "utf8" } = {}) => rpc("FileManagerRpc.writeFile", { filePath, content, encoding }),
    async list(directoryPath) { return (await rpc("FileManagerRpc.listDirectory", { directoryPath })).files; },
    /** This app's own folder: always readable and writable, by this app only. */
    async dataFolder() { return (await rpc("FileManagerRpc.getAppDataFolder", { appId: await appId() })).path; },
  }),
  commands: Object.freeze({
    /** The handler of a command declared in app.json with handler "frontend" (a UI action). */
    register(id, handler) {
      if (typeof id !== "string" || typeof handler !== "function") throw new TypeError("commands.register(id, async (input) => result)");
      frontCommands.set(id, handler);
      return () => frontCommands.delete(id);
    },
    /** The OS runs a front-end command through this (input already checked against the schema). */
    async run(id, input = {}) {
      const handler = frontCommands.get(id);
      if (!handler) throw new AppMageError("UNKNOWN_COMMAND", `No handler registered for "${id}".`);
      return handler(input);
    },
    list: () => [...frontCommands.keys()],
  }),
  // What the window shows, for the Assistant (app-spec §3 `state`): bounded summaries, read on
  // request. The app shell (/app-sdk/app-shell) registers its state({...}) fields here.
  states: Object.freeze({
    register(id, reader) {
      if (typeof id !== "string" || typeof reader !== "function") throw new TypeError("states.register(id, () => summary)");
      frontStates.set(id, reader);
      return () => frontStates.delete(id);
    },
    async read(id, query = {}) {
      const reader = frontStates.get(id);
      if (!reader) throw new AppMageError("UNKNOWN_STATE", `No state "${id}".`);
      return reader(query);
    },
    list: () => [...frontStates.keys()],
  }),
  /** Apply the person's current theme again (it is applied on load and on focus already). */
  applyTheme,
  on(topic, handler) {
    if (!listeners.has(topic)) listeners.set(topic, new Set());
    listeners.get(topic).add(handler);
    if (topic === "data-changed") watchChanges();
    if (topic === "network") watchNetwork();
    return () => listeners.get(topic)?.delete(handler);
  },
});

/**
 * Waits on the app's data version (AppBackendRpc.waitForChanges, a bounded long poll: the app's
 * origin has /rpc and no event channel) while anyone listens for "data-changed", and raises it
 * when another caller (the Assistant, another window) changed the data. Paused while the window is
 * hidden; the first wait after it shows again answers at once if something changed meanwhile. An
 * app without a backend (or an OS without the method) stops quietly.
 */
async function watchChanges() {
  if (watching || typeof window === "undefined") return;
  watching = true;
  let failures = 0;
  try {
    const id = await appId();
    while ((listeners.get("data-changed")?.size || 0) > 0) {
      if (document.hidden) { await new Promise((resolve) => document.addEventListener("visibilitychange", resolve, { once: true })); continue; }
      try {
        const answer = await rpc("AppBackendRpc.waitForChanges", seenVersion === null ? { appId: id } : { appId: id, since: seenVersion, timeoutMs: 8000 });
        failures = 0;
        if (noteVersion(answer?.version)) emit("data-changed", { version: answer.version });
      } catch (error) {
        if (["NO_BACKEND", "NOT_FOUND", "METHOD_NOT_FOUND", "PERMISSION_DENIED", "OWN_DATA_ONLY", "NO_APP_ID"].includes(error.code)) break;
        failures += 1;
        await new Promise((resolve) => setTimeout(resolve, Math.min(30_000, 1000 * 2 ** Math.min(failures, 5))));
      }
    }
  } catch {
    // No app id: nothing to watch.
  } finally {
    watching = false;
  }
}

/**
 * The OS's one connectivity signal: a bounded long poll on PlatformRpc.waitForConnectivity
 * (the app's origin has no event channel) while anyone listens for "network", raising
 * { online, state, reason, captivePortalUrl, clockSuspect, since, generation } on every change.
 * online is false only for "unavailable" and "blocked"; "unknown" is never offline. Paused while the
 * window is hidden. Needs no permission; on an older OS it stops quietly.
 */
let watchingNetwork = false;
async function watchNetwork() {
  if (watchingNetwork || typeof window === "undefined") return;
  watchingNetwork = true;
  let generation = null;
  let failures = 0;
  try {
    while ((listeners.get("network")?.size || 0) > 0) {
      if (document.hidden) { await new Promise((resolve) => document.addEventListener("visibilitychange", resolve, { once: true })); continue; }
      try {
        const answer = await rpc("PlatformRpc.waitForConnectivity", generation === null ? {} : { since: generation, timeoutMs: 8000 });
        failures = 0;
        if (answer && Number.isInteger(answer.generation) && answer.generation !== generation) {
          const first = generation === null;
          generation = answer.generation;
          const online = answer.state !== "unavailable" && answer.state !== "blocked";
          if (!(first && online)) emit("network", { online, ...answer });
        }
      } catch (error) {
        if (["NOT_GRANTED", "METHOD_NOT_FOUND", "NOT_FOUND", "PERMISSION_DENIED", "SYSTEM_ONLY", "UNKNOWN_METHOD"].includes(error.code)) break;
        failures += 1;
        await new Promise((resolve) => setTimeout(resolve, Math.min(30_000, 1000 * 2 ** Math.min(failures, 5))));
      }
    }
  } finally {
    watchingNetwork = false;
  }
}

// The OS look: the person's theme as --os-* CSS variables on the page's root, so an app styled
// with var(--os-...) follows theme, accent, fonts and light/dark like the built-in apps. Needs
// no permission.
let lastTokens = "";
async function applyTheme() {
  try {
    const { tokens = {}, mode } = await rpc("OSConfigurationRpc.getThemeTokens", { mode: scheme() });
    const text = JSON.stringify(tokens);
    if (text === lastTokens) return;
    lastTokens = text;
    const style = document.documentElement.style;
    for (const [name, value] of Object.entries(tokens)) style.setProperty(name, value);
    document.documentElement.dataset.osTheme = mode;
    document.documentElement.style.colorScheme = mode;
    emit("theme", { mode, tokens });
  } catch {
    // Not available (an older OS, a restart): the app's own fallbacks stay.
  }
}

if (typeof window !== "undefined") {
  watchPlatform();
  applyTheme();
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", applyTheme);
  addEventListener("focus", applyTheme);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) applyTheme(); });
  queueMicrotask(() => emit("lifecycle", { phase: "launch", url: location.href }));
  window.appmage = appmage;
  // An installed app's window is an OS UI Controller surface (app:<appId>), on its own origin's transport.
  if (/\.app\.localhost$/u.test(location.hostname)) {
    import("/app-sdk/ui-controller").then((m) => m.installAppUiController(appmage)).catch(() => {});
  }
}
