// The one availability resolver (First-Run Experience and Connectivity spec §5a).
//
// Whether a setting or feature applies on this computer, and if not why, is answered here and
// nowhere else. It combines three facts that already exist:
//   - the environment: /run/appmage/platform-capabilities.json, written at boot by
//     subsystems/platform-capabilities, environment.media = live | portable | installed
//     (rule: the installed marker on /var, see that crate's environment_media());
//   - the live operational state: Root1 platform.py leaves (network.internet and
//     the rest), relayed by PlatformCapabilityService, which AvailabilityService registers here;
//   - the machine policy: the profile switches in helpers/machine-policy.js.
// A device of a virtual machine also needs its part in the image (helpers/machine-parts.js).
//
//   available(id, ctx?) -> { id, available, reason, words, action }
//
// id is a feature name ("sync", "feature:sync"), or one condition: "media:live|portable|installed|
// kept" (kept = not live), "boot:<switch>", "setting:<group>.<key>" (its declared requires), or a
// platform leaf ("network.internet", "workloads.kvm"). words are the English sentence, which is
// also the translation key (clients show t(words)); action is the next step, or null.
//
// What is off while trying AppMageOS from its install drive is one declared list, LIVE_RULES.
// Settings declare what they need (settings-schema.json `requires: [...]`, a panel's
// `static requires = [...]`, an element's data-requires); services enforce with
// assertAvailable(), and assertMachineFeature() (machine-policy.js) is a call into it.
// "unknown" is never a refusal for the live rules or the network (a missing fact must not lock an
// installed computer out); only offering the installer needs media to be known to be live.
//
// scripts/check-availability-single-source.mjs fails on a new direct read of the installed marker
// or of environment.media outside this file.
import { readFile } from "node:fs/promises";
import { LIVE_USERNAME } from "./session-owner.js";
import { freeSpaceAt, LOW_SPACE_FLOOR_BYTES } from "./storage-space.js";
import { machinePolicy, machineBootAllowed, MACHINE_FEATURE_WORDS, MACHINE_POLICY_PATH } from "./machine-policy.js";
import { MACHINE_PARTS, machinePartMissing } from "./machine-parts.js";
import { loadSettingsSchema, settingConditions } from "./os-config/SettingsSchema.js";
import { WIFI_SETTINGS_LAUNCH } from "../../client/core/WifiJoin.js";

export const PLATFORM_SNAPSHOT_PATH = "/run/appmage/platform-capabilities.json";
export const MEDIA = Object.freeze(["live", "portable", "installed"]);
export const AVAILABILITY_EVENT = "availability-changed";

// An action is the next step: a label (translation key) and the RPC that takes it, so any client
// (Settings, the panel, the Assistant) can offer it the same way. kind says what it is.
const INSTALL_ACTION = Object.freeze({ kind: "install", label: "Install AppMageOS", rpc: "DesktopAppRegistryRpc.launchApp", params: Object.freeze({ id: "org.appmage.Installer" }) });
// Settings' own `tab` launch option: a fresh window opens on Wi-Fi, an open one switches to it
// (app:open-tab). A `url` here was ignored by Settings, so it only ever opened.
const WIFI_ACTION = Object.freeze({ kind: "settings", label: "Open Wi-Fi settings", panel: WIFI_SETTINGS_LAUNCH.tab, rpc: "DesktopAppRegistryRpc.launchApp", params: WIFI_SETTINGS_LAUNCH });
const WIRED_ACTION = Object.freeze({ kind: "settings", label: "Wired connections, VPN and proxy", panel: "network", rpc: "DesktopAppRegistryRpc.launchApp", params: Object.freeze({ id: "org.appmage.Settings", tab: "network" }) });
const SIGN_IN_ACTION = Object.freeze({ kind: "network-sign-in", label: "Sign in to this network", rpc: "PlatformRpc.openNetworkSignIn", params: Object.freeze({}) });

/**
 * What is off while trying AppMageOS from its install drive (media "live"): everything that is
 * account-bound or machine-bound and cannot be kept, or that would fill the memory the live
 * session runs in. One list; each entry is a feature name and the words the person reads.
 * Settings marks the matching panel, card or row; the service refuses with the same words.
 */
export const LIVE_RULES = Object.freeze([
  { feature: "sync", words: "Sync across your computers starts once AppMageOS is installed. While you try it, nothing here is kept after a restart." },
  { feature: "fileSync", words: "Folder sync starts once AppMageOS is installed. While you try it, files are kept in memory and are gone after a restart." },
  { feature: "backupSchedule", words: "Backup plans start once AppMageOS is installed. While you try it, nothing on this computer is kept to back up." },
  { feature: "accountSecurity", words: "Your password, recovery key and encrypted home folder are set up when you install AppMageOS. The account you are trying it with is temporary." },
  { feature: "users", words: "Accounts added while trying AppMageOS are gone after a restart. Add people once it is installed." },
  { feature: "storePublish", words: "Publishing to the Store starts once AppMageOS is installed: the key that signs your apps has to stay on this computer." },
  { feature: "systemUpdates", words: "Updates apply to an installed AppMageOS. While you try it from this drive, the system stays as it is." },
  { feature: "subsystems", words: "Android and Windows apps can be added once AppMageOS is installed: they need more space than trying it from memory allows." },
  { feature: "reopenApps", words: "Nothing is reopened after a restart while you're trying AppMageOS." },
]);

/**
 * Every feature the resolver knows. policy: machine-profile switches (machine-policy.js) that turn
 * it off; boot: a generic boot switch; requires: further conditions. A feature in LIVE_RULES is
 * also off in the live session. A name not listed here is treated as a policy switch of that name.
 */
export const FEATURES = Object.freeze({
  sync: { policy: ["sync"] },
  fileSync: {},
  backupSchedule: {},
  accountSecurity: {},
  users: {},
  storePublish: { policy: ["storePublish"], requires: ["network.internet"] },
  systemUpdates: {},
  subsystems: { policy: ["subsystems"] },
  reopenApps: {},
  mailSend: { policy: ["mailSend"] },
  voip: { policy: ["voip"] },
  calls: { policy: ["calls"] },
  chatLinking: { policy: ["chatLinking"] },
  sms: { policy: ["sms"] },
  remoteControl: { policy: ["remoteControl"] },
  installer: { boot: "installer", requires: ["media:live"], words: "AppMageOS is already installed here." },
  // The welcome tour starts by itself on an installed system's first login, never on the install drive.
  welcomeTour: { requires: ["media:kept"] },
  // What a virtual machine can be given, when its part is in the image.
  ...Object.fromEntries(Object.keys(MACHINE_PARTS).map((part) => [part, { part }])),
});

const LIVE_WORDS = "This applies once AppMageOS is installed. While you try it, nothing here is kept after a restart.";
const OFFLINE_WORDS = "You're offline. This needs the internet.";
const SIGN_IN_WORDS = "This network needs you to sign in first.";
const LEAF_WORDS = "This isn't available on this computer right now.";
/** A platform leaf with its own words and next step; every other leaf answers with LEAF_WORDS. */
const LEAF_ANSWERS = Object.freeze({
  "network.wifiAdapter": Object.freeze({ words: "No wireless adapter detected", action: WIRED_ACTION }),
});
const POLICY_WORDS = "This is turned off on this computer.";

/** Every sentence the resolver can answer with (the translation keys; tests check the dictionaries). */
export function availabilityWords() {
  return [...new Set([LIVE_WORDS, OFFLINE_WORDS, SIGN_IN_WORDS, LEAF_WORDS, POLICY_WORDS, FEATURES.installer.words,
    ...LIVE_RULES.map((rule) => rule.words), ...Object.values(LEAF_ANSWERS).map((leaf) => leaf.words),
    ...Object.values(MACHINE_PARTS).map((part) => part.words),
    INSTALL_ACTION.label, WIFI_ACTION.label, WIRED_ACTION.label, SIGN_IN_ACTION.label])];
}

// ── sources ──────────────────────────────────────────────────────────────────────────────────

let source = null;
/** AvailabilityService registers the live operational state: { connectivity(), state() }. */
export function setAvailabilitySource(next) { source = next && typeof next === "object" ? next : null; }

let mediaCache = null;

async function bootSnapshot(ctx = {}) {
  try { return JSON.parse(await readFile(ctx.snapshotPath || PLATFORM_SNAPSHOT_PATH, "utf8")) || null; } catch { return null; }
}

/** What this computer is: { kind: "host" | "vm" | "container" | "unknown", technology }. The one answer to "is this a virtual machine". */
export async function machineEnvironment(ctx = {}) {
  const environment = (await bootSnapshot(ctx))?.environment;
  return { kind: environment?.kind || "unknown", technology: environment?.technology || "none" };
}

/** The drive AppMageOS runs from: "usb", "card", "virtual", "internal" or "unknown" (storage.systemDrive). */
export async function systemDrive(ctx = {}) {
  const leaf = (await bootSnapshot(ctx))?.capabilities?.["storage.systemDrive"];
  return leaf?.state === "available" ? leaf.reason : "unknown";
}

/** environment.media of this boot, or "unknown". A boot-time fact: cached once known. */
export async function environmentMedia(ctx = {}) {
  if (MEDIA.includes(ctx.media) || ctx.media === "unknown") return ctx.media;
  const path = ctx.snapshotPath || PLATFORM_SNAPSHOT_PATH;
  if (mediaCache?.path === path) return mediaCache.media;
  const media = (await bootSnapshot(ctx))?.environment?.media;
  if (MEDIA.includes(media)) { mediaCache = { path, media }; return media; }
  return "unknown";
}
/**
 * The live session's account and its password, stated in every administrator prompt while trying
 * AppMageOS (spec §5 "If an admin prompt can appear, the live password is stated in it"). Not a
 * secret: it is the same on every install drive, set by ensure-default-homed-user (its
 * APPMAGE_DEFAULT_PASSWORD default) and in the user guide.
 */
export const LIVE_ACCOUNT = Object.freeze({ username: LIVE_USERNAME, password: "appmage" });

/** The password to show in an administrator prompt for USERNAME: the live account's, only on the install drive. */
export async function liveAdminPasswordHint(username, ctx = {}) {
  if (username !== LIVE_ACCOUNT.username) return null;
  return (await environmentMedia(ctx)) === "live" ? LIVE_ACCOUNT.password : null;
}

/**
 * Large downloads while trying AppMageOS (spec §5 "a warning before a large download
 * would fill the in-memory space"). The live session's /var is memory, so every download entry
 * point (App Center installs and updates, local AI models) asks here first, with the size when it
 * knows it. One answer, the same words everywhere:
 *   ok        not live, or the download fits comfortably;
 *   tight     it would use more than half of what is left (or, size unknown, little is left):
 *             the person may go ahead after confirming (confirmable);
 *   too-large it does not fit at all: refused.
 */
export const LIVE_SPACE_PATH = "/var";
export const LIVE_SPACE_TIGHT_SHARE = 0.5;
// The same floor as the one low-space threshold (helpers/storage-space.js).
export const LIVE_SPACE_LOW_BYTES = LOW_SPACE_FLOOR_BYTES;
export const LIVE_SPACE_WORDS = Object.freeze({
  tight: "While you try AppMageOS, downloads are kept in memory, and this one would use most of what is left. Download it anyway, or install AppMageOS first?",
  "too-large": "This download is larger than the memory left while you try AppMageOS. Install AppMageOS first to download it.",
});

export async function liveSpace(bytes, ctx = {}) {
  const need = Number.isFinite(bytes) && bytes > 0 ? bytes : null;
  if ((await environmentMedia(ctx)) !== "live") return { verdict: "ok", needBytes: need, freeBytes: null };
  let free = ctx.freeBytes;
  if (!Number.isFinite(free)) {
    try { free = (await freeSpaceAt(ctx.spacePath || LIVE_SPACE_PATH)).availableBytes; }
    catch { return { verdict: "ok", needBytes: need, freeBytes: null }; } // unknown is never a refusal
  }
  const verdict = need != null
    ? (need >= free ? "too-large" : need > free * LIVE_SPACE_TIGHT_SHARE ? "tight" : "ok")
    : (free < LIVE_SPACE_LOW_BYTES ? "tight" : "ok");
  return { verdict, needBytes: need, freeBytes: free, ...(verdict === "ok" ? {} : { words: LIVE_SPACE_WORDS[verdict], confirmable: verdict === "tight" }) };
}

/**
 * Throws { code: "LIVE_SPACE_TIGHT" (confirmable) or "LIVE_SPACE_TOO_LARGE", message: words } unless the download may start.
 * A tight one starts when the caller passes confirmed: true (the person said "Download anyway").
 */
export async function assertLiveSpace(bytes, { confirmed = false } = {}, ctx = {}) {
  const answer = await liveSpace(bytes, ctx);
  if (answer.verdict === "ok" || (answer.verdict === "tight" && confirmed)) return answer;
  throw Object.assign(new Error(answer.words), {
    code: answer.verdict === "tight" ? "LIVE_SPACE_TIGHT" : "LIVE_SPACE_TOO_LARGE", confirmable: answer.confirmable,
    details: { verdict: answer.verdict, confirmable: answer.confirmable }, action: INSTALL_ACTION,
  });
}

/** Tests only: forget the cached boot fact. */
export function resetAvailabilityCache() { mediaCache = null; }

async function connectivityOf(ctx) {
  if (ctx.connectivity !== undefined) return ctx.connectivity;
  try { return (await source?.connectivity?.()) || null; } catch { return null; }
}

async function stateOf(ctx) {
  if (ctx.state !== undefined) return ctx.state;
  try { return (await source?.state?.()) || null; } catch { return null; }
}

// ── answers ──────────────────────────────────────────────────────────────────────────────────

const yes = (id) => ({ id, available: true, reason: "available", words: "", action: null });
const no = (id, reason, words, action = null) => ({ id, available: false, reason, words, action });

async function installAction(ctx, seen) {
  if (seen.has("feature:installer")) return null;
  const answer = await resolve("feature:installer", ctx, seen);
  return answer.available ? INSTALL_ACTION : null;
}

function parse(id) {
  const text = String(id || "").trim();
  const colon = text.indexOf(":");
  if (colon > 0) return { kind: text.slice(0, colon), name: text.slice(colon + 1) };
  if (text.includes(".")) return { kind: "leaf", name: text };
  return { kind: "feature", name: text };
}

async function resolveMedia(id, wanted, ctx, seen) {
  const media = await environmentMedia(ctx);
  if (wanted === "kept") {
    return media === "live" ? no(id, "live-session", LIVE_WORDS, await installAction(ctx, seen)) : yes(id);
  }
  if (!MEDIA.includes(wanted)) return no(id, "unknown-condition", LEAF_WORDS);
  if (media === wanted) return yes(id);
  // Only an explicit "live" is the install drive: an unknown boot fact never offers installing.
  return no(id, media === "unknown" ? "media-unknown" : `media-${media}`, wanted === "live" ? FEATURES.installer.words : LIVE_WORDS,
    wanted === "live" ? null : await installAction(ctx, seen));
}

async function resolveLeaf(id, leaf, ctx) {
  if (leaf === "network.internet") {
    const connectivity = await connectivityOf(ctx);
    if (!["unavailable", "blocked"].includes(connectivity?.state)) return yes(id); // available, degraded and unknown: never treated as offline (§2)
    const settings = (await resolveLeaf("network.wifiAdapter", "network.wifiAdapter", ctx)).available ? WIFI_ACTION : WIRED_ACTION;
    if (connectivity.state === "unavailable") return no(id, "offline", OFFLINE_WORDS, settings);
    return no(id, "network-sign-in", SIGN_IN_WORDS, connectivity.captivePortalUrl ? SIGN_IN_ACTION : settings);
  }
  const state = await stateOf(ctx);
  const value = state?.operational?.[leaf]?.state || state?.static?.capabilities?.[leaf]?.state || "unknown";
  return ["available", "degraded", "unknown", "checking"].includes(value) ? yes(id)
    : no(id, `${leaf}-${value}`, LEAF_ANSWERS[leaf]?.words || LEAF_WORDS, LEAF_ANSWERS[leaf]?.action || null);
}

async function resolveFeature(id, name, ctx, seen) {
  const declared = FEATURES[name] || { policy: [name] };
  const policyPath = ctx.policyPath || MACHINE_POLICY_PATH;
  const off = declared.policy?.length ? await machinePolicy(policyPath) : {};
  for (const sw of declared.policy || []) {
    if (off[sw] === false) return no(id, "machine-policy", MACHINE_FEATURE_WORDS[sw] || POLICY_WORDS);
  }
  if (declared.boot && !await machineBootAllowed(declared.boot, policyPath)) {
    return no(id, "machine-policy", MACHINE_FEATURE_WORDS[declared.boot] || POLICY_WORDS);
  }
  if (declared.part && await machinePartMissing(declared.part, ctx.root)) return no(id, "part-missing", MACHINE_PARTS[declared.part].words);
  const rule = LIVE_RULES.find((entry) => entry.feature === name);
  if (rule && await environmentMedia(ctx) === "live") return no(id, "live-session", rule.words, await installAction(ctx, seen));
  for (const condition of declared.requires || []) {
    const answer = await resolve(condition, ctx, seen);
    if (!answer.available) return { ...answer, id, words: declared.words && answer.reason.startsWith("media-") ? declared.words : answer.words };
  }
  return yes(id);
}

async function resolveSetting(id, name, ctx, seen) {
  const schema = ctx.schema || await loadSettingsSchema();
  const dot = name.indexOf(".");
  const group = name.slice(0, dot), key = name.slice(dot + 1);
  const groupSpec = schema?.groups?.[group];
  const conditions = [...settingConditions(groupSpec), ...settingConditions(groupSpec?.settings?.[key])];
  for (const condition of conditions) {
    const answer = await resolve(condition, ctx, seen);
    if (!answer.available) return { ...answer, id };
  }
  return yes(id);
}

async function resolve(id, ctx, seen) {
  const { kind, name } = parse(id);
  const key = `${kind}:${name}`;
  if (!name || seen.has(key)) return yes(id);
  const next = new Set(seen).add(key);
  switch (kind) {
    case "feature": return resolveFeature(id, name, ctx, next);
    case "media": return resolveMedia(id, name, ctx, next);
    case "boot": return await machineBootAllowed(name, ctx.policyPath || MACHINE_POLICY_PATH)
      ? yes(id) : no(id, "machine-policy", MACHINE_FEATURE_WORDS[name] || POLICY_WORDS);
    case "setting": return resolveSetting(id, name, ctx, next);
    case "leaf": return resolveLeaf(id, name, ctx);
    default: return no(id, "unknown-condition", LEAF_WORDS);
  }
}

/** Whether `id` (or every id of a list, first refusal wins) applies here: { id, available, reason, words, action }. Never throws. */
export async function available(id, ctx = {}) {
  const ids = [].concat(id).filter(Boolean);
  if (!ids.length) return yes("");
  for (const one of ids) {
    let answer;
    try { answer = await resolve(one, ctx, new Set()); }
    catch { answer = yes(one); }
    if (!answer.available || ids.length === 1) return answer;
  }
  return yes(ids.join(","));
}

/**
 * Throws when `ids` do not apply here, with the answer's words as the message. A machine-profile
 * refusal keeps its code MACHINE_POLICY (the desktop's lease indicator opens on it); every other
 * refusal is NOT_AVAILABLE_HERE with its reason (live-session, offline, network-sign-in, ...).
 */
export async function assertAvailable(ids, ctx = {}) {
  for (const id of [].concat(ids)) {
    const answer = await available(id, ctx);
    if (answer.available) continue;
    const name = parse(id).name;
    throw Object.assign(new Error(answer.words || POLICY_WORDS), {
      code: answer.reason === "machine-policy" ? "MACHINE_POLICY" : "NOT_AVAILABLE_HERE",
      feature: name, reason: answer.reason, action: answer.action,
    });
  }
}

/**
 * Everything that is off here, for Settings, the Assistant and os-cfg: the media, and every declared
 * feature, setting and fact with its own words that does not apply, each with its words and action.
 */
export async function availabilitySummary(ctx = {}) {
  const media = await environmentMedia(ctx);
  const unavailable = [];
  for (const name of Object.keys(FEATURES)) {
    const answer = await available(`feature:${name}`, ctx);
    if (!answer.available) unavailable.push(answer);
  }
  // Facts with their own words decide pages (the Wi-Fi page), so a change of one is a change of the answer.
  for (const leaf of Object.keys(LEAF_ANSWERS)) {
    const answer = await available(leaf, ctx);
    if (!answer.available) unavailable.push(answer);
  }
  try {
    const schema = ctx.schema || await loadSettingsSchema();
    for (const [group, spec] of Object.entries(schema?.groups || {})) {
      for (const [key, setting] of Object.entries(spec?.settings || {})) {
        if (!settingConditions(spec).length && !settingConditions(setting).length) continue;
        const answer = await available(`setting:${group}.${key}`, { ...ctx, schema });
        if (!answer.available) unavailable.push(answer);
      }
    }
  } catch {}
  return { media, unavailable };
}
