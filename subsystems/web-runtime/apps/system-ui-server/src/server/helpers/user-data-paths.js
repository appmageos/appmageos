// Where this session keeps its per-user data (user-home-persistence.md section 1b).
//
// The one resolver is /usr/lib/appmage/appmage_user_dirs.py. It writes the session environment
// (/run/appmage/user-dirs/<uid>.env, read by user-session-server@.service and the shell units):
// for a person, XDG_CONFIG/DATA/STATE_HOME inside their home (so an encrypted home encrypts
// them); for the greeter, system and live accounts, /var/lib/appmage/users/<uid>. This module
// only reads that environment. It never builds a /var/lib/appmage/users/<uid> path itself:
// tests/no-hardcoded-user-data-paths.test.js fails on one anywhere in session code.
//
// The fallbacks are the XDG defaults inside the home (tests, development hosts), never /var.
import os from "node:os";
import path from "node:path";
import { childEnvironment } from "../../../../user-session-server/src/runtime-kit/ChildEnvironment.js";

function home(env) {
  return path.isAbsolute(env.HOME || "") ? env.HOME : os.homedir();
}

function absolute(value, fallback) {
  return path.isAbsolute(value || "") ? value : fallback;
}

export function userConfigHome(env = process.env) {
  return absolute(env.XDG_CONFIG_HOME, path.join(home(env), ".config"));
}

export function userDataHome(env = process.env) {
  return absolute(env.XDG_DATA_HOME, path.join(home(env), ".local", "share"));
}

export function userStateHome(env = process.env) {
  return absolute(env.XDG_STATE_HOME, path.join(home(env), ".local", "state"));
}

/** The cache: inside an encrypted home for a LUKS account, else the /var cache tier (resolver). */
export function userCacheHome(env = process.env) {
  return absolute(env.XDG_CACHE_HOME, path.join(home(env), ".cache"));
}

/** The session's own files: session/elevation secrets, agent token, machine account, Supernet and update state. */
export function appmageStateDir(env = process.env) {
  return absolute(env.APPMAGE_STATE_DIR, path.join(userStateHome(env), "appmage"));
}

/** The per-person settings folder of the OS (OSConfigurationService), with the Assistant's own stores in it. */
export function settingsDir(env = process.env) {
  return path.join(userConfigHome(env), "desktop-config");
}

/**
 * Files that hold a secret, or that steer the Assistant. Every store of that kind is listed here and
 * gets its path from `protectedStore(name)`; the Assistant's sandbox, file tools, path gate and the file
 * index are all built from this list (ai/permissions/ProtectedPlaces.js), so a store added here is
 * protected everywhere from the day it exists. scripts/check-protected-places.mjs keeps it complete.
 *
 *   secret             never mounted in the sandbox; the person is asked about every read or write
 *   assistant-control  the same, and the Assistant never writes or deletes it, in any mode
 *   private            the person's own content kept by an OS app (mail, calls, chats, their pictures' previews):
 *                      as `secret`, but a search the person makes in Files still finds it. The apps' own
 *                      commands (MailRpc, ChatRpc, ...) are the way in, under their own permissions
 *   instructions       anyone may read it; the person is asked about every change by the Assistant. Also what
 *                      runs by itself later (shell start files, autostart, installed apps' code), and the
 *                      settings files: the settings commands change them, under each setting's own rules
 *
 * An installed app reaches none of them, whatever it was granted (permissions/PermissionGate.js).
 *
 * Every other store of ours is listed below with registerOpen() and the reason it needs no protection.
 * scripts/check-protected-places.mjs fails on a store in the code that is in neither list.
 */
export const PROTECTED_KINDS = Object.freeze(["secret", "assistant-control", "private", "instructions"]);
const BASES = Object.freeze({
  home: (env) => home(env), config: userConfigHome, data: userDataHome, state: userStateHome, cache: userCacheHome,
  appState: appmageStateDir, settings: settingsDir,
});
const HOME_DEFAULTS = Object.freeze({ home: "", config: ".config", data: ".local/share", state: ".local/state", cache: ".cache", appState: ".local/state/appmage", settings: ".config/desktop-config" });
const stores = new Map();
const open = [];

/** Adds one store to the registry. `base` is a key of BASES, `rel` the path under it. */
export function registerProtected(name, kind, base, rel = "") {
  if (!PROTECTED_KINDS.includes(kind)) throw new Error(`Protected kind must be one of ${PROTECTED_KINDS.join(", ")}`);
  if (!BASES[base]) throw new Error(`Unknown base folder "${base}"`);
  if (path.isAbsolute(rel) || rel.split("/").includes("..")) throw new Error("A protected path is relative to its base folder");
  if (stores.has(name)) throw new Error(`Protected store "${name}" is registered twice`);
  stores.set(name, Object.freeze({ name, kind, base, rel }));
}

/** Names one store of ours that anyone may read under the ordinary file rules, and why. */
function registerOpen(base, rel, reason) {
  if (!BASES[base] || !rel || String(reason || "").length < 12) throw new Error(`An open store needs a base folder, a place and a reason ("${rel}")`);
  open.push(Object.freeze({ base, rel, reason }));
}

registerProtected("app-state", "secret", "appState"); // session and elevation keys, agent token, machine account, device trust
registerProtected("speech-benchmark", "assistant-control", "cache", "appmage/speech-check.json");
registerProtected("saved-approvals", "assistant-control", "appState", "ai-agent");
registerProtected("keyring", "secret", "config", "appmage/keyring");
registerProtected("carried-sign-in", "secret", "config", "appmage/pending");
registerProtected("online-accounts", "secret", "settings", "online_accounts.json");
registerProtected("online-accounts-unread", "secret", "settings", "online_accounts_unread"); // lists that could not be read, kept (AccountListFile)
registerProtected("settings-unread", "secret", "settings", "settings_unread"); // copies of settings files that could not be read, whatever is in them (keep-unreadable.js)
registerProtected("online-accounts-removals", "secret", "settings", "online_accounts_removals.json"); // removed accounts whose data is not all gone (AccountData)
registerProtected("assistant-settings", "assistant-control", "settings", "ai");
registerProtected("assistant-store", "assistant-control", "settings", "ai-agent"); // conversations, memory, triggers, workflows, permissions
registerProtected("assistant-trace", "assistant-control", "settings", "agent");
registerProtected("assistant-store-legacy", "assistant-control", "config", "appmage/ai-agent");
registerProtected("assistant-settings-legacy", "assistant-control", "config", "appmage/ai");
registerProtected("night-light-arguments", "instructions", "config", "appmage/night-light.env"); // the command line wlsunset.service starts with; may hold the place
registerProtected("app-permissions", "assistant-control", "data", "appmage/app-permissions.json");
registerProtected("browser-profile", "secret", "data", "appmage/browser"); // cookies, saved sessions
registerProtected("external-app-sessions", "secret", "data", "appmage/web-pools");
registerProtected("whatsapp-session", "secret", "data", "appmage/whatsapp");
registerProtected("account-sync", "secret", "data", "appmage/sync");
registerProtected("standing-instructions", "instructions", "home", "agents.md");
registerProtected("standing-instructions-upper", "instructions", "home", "AGENTS.md");
registerProtected("installed-apps", "instructions", "data", "appmage/apps"); // each app's package and state
registerProtected("app-data", "instructions", "data", "appmage/app-data"); // each app's own files; an app reaches its own folder only
registerProtected("app-runtime", "instructions", "data", "appmage/app-runtime");
registerProtected("site-permissions", "assistant-control", "data", "appmage/site-permissions.json"); // what the person allowed each website
registerProtected("app-scopes", "instructions", "data", "appmage/app-scopes.json"); // which addresses an app's window may open
registerProtected("automation", "instructions", "data", "appmage/automation"); // the person's automations
registerProtected("shell-web-data", "secret", "data", "shell"); // cookies and page storage of the OS's own pages
registerProtected("shell-web-cache", "secret", "cache", "shell");
// The person's own content, kept by the apps of the OS.
registerProtected("mail", "private", "data", "appmage/mail"); // messages, drafts, attachments
registerProtected("chat", "private", "data", "appmage/chat"); // conversations and their media
registerProtected("contacts", "private", "data", "appmage/contacts");
registerProtected("calendar", "private", "data", "appmage/calendar");
registerProtected("calls", "private", "data", "appmage/voip"); // call history, transcripts, summaries
registerProtected("media-library", "private", "data", "appmage/media"); // what was played, and where the person's media is
registerProtected("backup-copies", "private", "data", "appmage/.backup-export"); // copies of all these databases during a backup
registerProtected("automation-results", "private", "data", "appmage/automation/executions");
registerProtected("app-view-state", "private", "settings", "app-state"); // how each app was left: open items, histories
registerProtected("desktop-layout", "private", "settings", "desktop-canvas.json"); // the text of the person's notes on the desktop
registerProtected("clipboard-history", "private", "cache", "cliphist");
registerProtected("browser-cache", "private", "cache", "appmage/browser"); // the pages the person opened
registerProtected("external-app-cache", "private", "cache", "appmage/web-pools");
registerProtected("spoken-answers", "private", "cache", "appmage/tts-cache"); // what the Assistant said, as sound
registerProtected("spelling-words", "private", "config", "enchant"); // the words the person added to the Browser's dictionary
registerProtected("media-previews", "private", "cache", "appmage/thumbnails");
registerProtected("file-previews", "private", "cache", "appmage/file-previews"); // small pictures of the person's pictures and videos
registerProtected("scanned-pages", "private", "cache", "appmage/scans"); // the pages of the document being scanned
// Ours, and open. A folder of the person's work is as open as their Documents.
registerOpen("data", "appmage/projects", "the person's projects; the Assistant works in them");
registerOpen("data", "appmage/experience", "the person's experience projects; the Assistant works in them");
registerOpen("data", "appmage/creations", "apps and themes being made; the Assistant works in them");
registerOpen("data", "appmage/themes", "pictures and sounds of installed themes");
registerOpen("data", "appmage/assets", "the list of downloadable 3D models, sounds and textures");
registerOpen("data", "appmage/store", "the App Store's catalogue copy and what was installed from it");
registerOpen("data", "appmage/app-center", "which apps were installed from where");
registerOpen("data", "appmage-boxes", "packages on their way into a Box");
registerOpen("data", "appmage/app-window-options.json", "tray and start options of app windows, shown in Settings");
registerOpen("config", "appmage/extensions", "desktop widgets; each runs without network or access to the desktop");
registerOpen("config", "appmage/applets", "panel applets of older versions, which are no longer loaded");
registerOpen("config", "appmage/themes", "installed themes");
registerOpen("config", "appmage/apps", "an app's look, such as the Terminal's font size");
registerOpen("config", "appmage/ai-allowance-notices.json", "which allowance notices were already shown");
registerOpen("cache", "appmage/app-center", "the App Center's lists of apps");
registerOpen("cache", "appmage/icons", "icons of apps");
registerOpen("cache", "appmage/theme-thumbs", "small pictures of themes");
registerOpen("cache", "appmage/theme-screens", "small pictures of themes");
registerOpen("cache", "appmage/wallpaper-traits.json", "colours of wallpapers");
registerOpen("cache", "appmage/assets-staging", "a downloaded 3D model, sound or texture before it is installed");
registerOpen("cache", "appmage/studio", "rendered scenes and sounds of Studio projects, which are open too");
// The settings folder whole: what starts with the session, key combinations and what they run, remote access,
// protection. SETTINGS_FILES names what else the OS keeps in it, so that a new file there is still classified.
registerProtected("settings-files", "instructions", "settings");
/** Files of the settings folder that hold nothing private, and what each one is. */
export const SETTINGS_FILES = Object.freeze({
  "ai-account-health.json": "which connected AI account last answered, without its key",
  "window-memory.json": "where windows were last",
  "session-end-schedule.json": "when the computer is to shut down",
  "weather-source.json": "which weather service answered last",
  "display.json": "the display settings",
  "display-layouts.json": "how monitors were arranged",
  "display-trial.json": "how they were before a change nobody has kept yet",
  "settings-history.json": "earlier values of settings, for Undo; never the desktop's notes or a secret",
  "current-desktop-wallpaper.jpg": "the picture shown on the desktop",
});
// What a shell or the session starts by itself.
for (const rel of [".bashrc", ".bash_profile", ".bash_login", ".bash_logout", ".profile", ".zshrc", ".zprofile", ".zshenv", ".zlogin", ".zlogout", ".local/bin", ".gitconfig"]) registerProtected(`start:${rel}`, "instructions", "home", rel);
for (const rel of ["fish", "environment.d", "autostart", "systemd", "git"]) registerProtected(`start:config/${rel}`, "instructions", "config", rel);
for (const rel of ["applications", "systemd"]) registerProtected(`start:data/${rel}`, "instructions", "data", rel);

/** Every registered store, as { name, kind, base, rel }. */
export const protectedStores = () => [...stores.values()];

/** Every open store, as { base, rel, reason }. */
export const openStores = () => [...open];

/** Where this session keeps one registered store (with `segments` under it). */
export function protectedStore(name, segments = [], env = process.env) {
  const store = stores.get(name);
  if (!store) throw new Error(`No protected store named "${name}"`);
  return path.join(BASES[store.base](env), store.rel, ...segments);
}

/**
 * The absolute places of every registered store for a home folder: the default place inside that home,
 * and, for this session's own home, the place its environment names.
 */
export function protectedStorePlaces(homeDir, env = process.env) {
  const places = new Map();
  for (const store of stores.values()) {
    const inHome = path.join(homeDir, HOME_DEFAULTS[store.base], store.rel);
    places.set(inHome, { path: inHome, kind: store.kind, name: store.name });
    if (path.resolve(homeDir) !== path.resolve(home(env))) continue;
    const here = protectedStore(store.name, [], env);
    if (!places.has(here)) places.set(here, { path: here, kind: store.kind, name: store.name });
  }
  return [...places.values()];
}

/**
 * The per-user store in /var that stays there for every account (scope A for 0.3): the Flatpak user
 * installation and Waydroid's data. Null when the session did not get one (tests, other hosts).
 */
export function userStore(env = process.env) {
  return path.isAbsolute(env.APPMAGE_USER_STORE || "") ? env.APPMAGE_USER_STORE : null;
}

/**
 * The environment for Waydroid commands. Waydroid keeps its user data under XDG_DATA_HOME/waydroid,
 * which stays in the /var store (Android UIDs cannot be chowned inside an idmapped homed home; Root1
 * checks the mount against that store). Its generated launchers land in that store's applications.
 */
export function waydroidEnvironment(env = childEnvironment()) {
  const store = userStore(env);
  return store ? { ...env, XDG_DATA_HOME: path.join(store, "data") } : { ...env };
}

/** The move into the home failed and the old location is still in use: the reason code, else null. */
export function homeDataWarning(env = process.env) {
  return env.APPMAGE_HOME_DATA_WARNING || null;
}

const RESOLVER = "/usr/lib/appmage/appmage-user-dirs";

/**
 * Another account's locations, from the resolver itself (root-side callers: the gateway, first-boot
 * provisioning). Returns {class, layout, home, homeActive, config, data, state, appState, store,
 * cache, flatpak, waydroid}. A person's home paths are only usable while `homeActive` is true.
 * @param {number|string} uid
 * @param {{execFile?: Function, resolver?: string}} [options]
 */
export async function resolveUserDirs(uid, { execFile = defaultExecFile, resolver = RESOLVER } = {}) {
  const value = String(uid);
  if (!/^\d{1,10}$/.test(value)) throw new Error("Invalid uid");
  const { stdout } = await execFile(resolver, [value, "--json"], { timeout: 5000 });
  return JSON.parse(stdout);
}

async function defaultExecFile(file, args, options) {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  return promisify(execFile)(file, args, options);
}
