// App permissions (app-spec §11): the one vocabulary every RPC method, app
// command, package manifest and grant uses. Pure data and pure functions: the catalogue generator,
// the RPC gate, AppPackages and Settings all import it, so a name means the same thing everywhere.
//
// A tag names what a call touches, not who may make it. System code (the shell, the built-in
// apps, the Assistant) passes every tag; an installed app (trust local, store or side-loaded)
// passes only the tags it was granted. Two tags are special:
//   - "own-data": the app's own state; always allowed, to that app only;
//   - "system-only": never grantable (shell, administration, privileged, the Assistant's own
//     controls, other people's accounts and credentials).
//
// Each permission has:
//   risk    the risk class it lets an app reach (agent-risk.js order); an installed app's command
//           runs at no less than the highest risk among its granted permissions (§11.2 security 5).
//   prompt  true = asked at first use (Allow once / Always allow); false = granted at install.
//   scope   how a grant may narrow it: "folder" (files.read:Documents), "setting" (settings.read:
//           appearance), "domains" (network:example.org). An unscoped grant covers everything.

export const SYSTEM_ONLY = "system-only";
export const OWN_DATA = "own-data";

/** Risk classes, lowest to highest (same order as the catalogue). */
export const RISK_ORDER = Object.freeze(["read", "local-write", "outward", "destructive", "privileged"]);

const p = (label, risk, prompt, extra = {}) => Object.freeze({ label, risk, prompt, ...extra });

export const APP_PERMISSIONS = Object.freeze({
  [OWN_DATA]: p("keep its own data", "local-write", false, { always: true }),
  "files.read": p("read your files", "read", true, { scope: "folder" }),
  "files.readwrite": p("change and delete your files", "destructive", true, { scope: "folder" }),
  "file-picker": p("open files you pick", "read", false),
  network: p("reach the internet", "outward", false, { scope: "domains" }),
  camera: p("use the camera", "read", true),
  microphone: p("use the microphone", "read", true),
  "screen-capture": p("record your screen", "read", true),
  location: p("know where this device is", "read", true),
  "clipboard.read": p("read what you copy", "read", true),
  "clipboard.write": p("copy to the clipboard", "local-write", false),
  notifications: p("show notifications", "local-write", false),
  "contacts.read": p("read your contacts", "read", true),
  "contacts.write": p("change your contacts", "destructive", true),
  "calendar.read": p("read your calendar", "read", true),
  "calendar.write": p("change your calendar", "destructive", true),
  "mail.read": p("read your mail", "read", true),
  "mail.write": p("organise and delete your mail", "destructive", true),
  "mail.send": p("send mail as you", "outward", true),
  "messages.read": p("read your messages", "read", true),
  "messages.write": p("organise and delete your messages", "destructive", true),
  "messages.send": p("send messages as you", "outward", true),
  "media.read": p("see your music and video library", "read", false),
  "media.write": p("change your playlists and library", "local-write", false),
  "media.control": p("show and control what is playing", "local-write", false),
  "apps.launch": p("open other apps, files and links", "local-write", false),
  background: p("keep running in the background", "local-write", true),
  startup: p("start when you sign in", "local-write", true),
  "settings.read": p("read your settings", "read", false, { scope: "setting" }),
  "settings.write": p("change your settings", "local-write", true, { scope: "setting" }),
  "share.open-unprompted": p("open the share sheet without asking", "outward", true),
  "shortcuts.global": p("use keyboard shortcuts everywhere", "local-write", true),
  [SYSTEM_ONLY]: p("system only", "privileged", false, { grantable: false }),
});

/** Every tag an RPC method or app command may carry. */
export const PERMISSION_TAGS = Object.freeze(Object.keys(APP_PERMISSIONS));
export const isPermissionTag = (tag) => Object.hasOwn(APP_PERMISSIONS, tag);

/** Package-manifest names from before this vocabulary, mapped onto it. */
export const LEGACY_PERMISSIONS = Object.freeze({ clipboard: ["clipboard.read", "clipboard.write"] });

const GRANT_PATTERN = /^([a-z][a-z.-]*)(?::([\w./~ -]{1,200}))?$/u;

/**
 * Parse "files.read:Documents" -> { permission: "files.read", scope: "Documents" }.
 * Throws a coded error for an unknown name, a scope on an unscoped permission, a folder scope
 * that leaves home, and anything system-only (never grantable).
 */
export function parseGrant(value) {
  const match = GRANT_PATTERN.exec(String(value ?? ""));
  const fail = (why) => Object.assign(new Error(`"${value}": ${why}`), { code: "PERMISSION_INVALID" });
  if (!match) throw fail("not a permission");
  const [, permission, scope = null] = match;
  const spec = APP_PERMISSIONS[permission];
  if (!spec) throw fail(`unknown permission (known: ${grantablePermissions().join(", ")})`);
  if (spec.grantable === false) throw Object.assign(fail("system-only permissions are never granted to an app"), { code: "PERMISSION_NOT_GRANTABLE" });
  if (spec.always) return { permission, scope: null };
  if (scope !== null && !spec.scope) throw fail("takes no scope");
  if (scope !== null && spec.scope === "folder" && (scope.startsWith("/") || scope.split("/").includes(".."))) throw fail("a folder inside your home, e.g. Documents");
  return { permission, scope };
}

/** Expand a manifest list (legacy names included) into parsed grants. Throws on the first bad one. */
export function normalizeRequested(list = []) {
  const out = [];
  for (const item of Array.isArray(list) ? list : []) {
    for (const name of LEGACY_PERMISSIONS[item] || [item]) out.push(parseGrant(name));
  }
  const seen = new Set();
  return out.filter((g) => { const key = `${g.permission}:${g.scope ?? ""}`; if (seen.has(key)) return false; seen.add(key); return true; });
}

export const grantablePermissions = () => PERMISSION_TAGS.filter((t) => APP_PERMISSIONS[t].grantable !== false && !APP_PERMISSIONS[t].always);
export const grantKey = ({ permission, scope }) => (scope ? `${permission}:${scope}` : permission);

const rank = (risk) => { const i = RISK_ORDER.indexOf(risk); return i < 0 ? RISK_ORDER.length : i; };
export const maxRisk = (...risks) => risks.flat().filter(Boolean).reduce((a, b) => (rank(b) > rank(a) ? b : a), "read");

/**
 * §11.2 security 5: an installed app's command runs at no less than the highest risk among the
 * permissions the app holds (a "read" command in an app that can send mail is an outward act).
 */
export function effectiveCommandRisk(declaredRisk, grantedPermissions = []) {
  const reached = grantedPermissions.map((g) => APP_PERMISSIONS[typeof g === "string" ? parseGrantLoose(g) : g.permission]?.risk);
  return maxRisk(declaredRisk || "read", reached);
}
const parseGrantLoose = (value) => String(value).split(":")[0];

/** The permission a tag needs for display ("read your contacts"). */
export const permissionLabel = (tag) => APP_PERMISSIONS[tag]?.label || tag;
