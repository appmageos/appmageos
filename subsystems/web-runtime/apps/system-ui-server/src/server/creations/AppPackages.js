// Package and install apps that are not part of the OS image.
//
// One install path for every trust level that is not "system" (app-spec §11):
//   local        built on this machine by the person or the Assistant (creation deploy);
//   store        signed and reviewed (store publishing comes later);
//   side-loaded  a package from anywhere else, with stricter defaults.
// System apps are in the image and never pass through here; they keep working unchanged.
//
// The manifest is the package's app.json (app-spec §2). The installer, never the package, sets
// `trust`: a package that declares it is refused. `permissions` is declared and may be empty.
//
// Layout in the person's data home ($XDG_DATA_HOME, by default ~/.local/share; `dataHome` below),
// all of it theirs, nothing system-wide:
//   appmage/apps/<id>/versions/<n>/   each installed version (app.json + files)
//   appmage/apps/<id>/state.json      { current, previous, trust, ... }
//   appmage/app-data/<id>/            the app's data: survives updates and rollbacks; uninstall
//                                     asks whether to keep it. A web app's storage is in its web/.
//
// A version installed from a signed package (.appmage, AppImage.js) is
//   versions/<n>/app.json             the manifest (as above)
//   versions/<n>/package.json         the signed envelope (body + signature): files, chunk index
//   versions/<n>/image.erofs          the read-only image, fs-verity enabled; Root1 MountAppImage
//                                     measures and mounts that inode at
//                                     /run/appmage/apps/<uid>/<id>@<n> when the app runs
// state.json pins the publisher key of the first install; an update must be signed by it (or by
// a new key the old one signed over). A side-loaded package needs its source allowed once
// (sources.json). A disabled app (kill switch, known-bad list) keeps its data and won't start.
import { checkWindowOptionFields, manifestWindowOptions } from "../desktop/AppWindowOptions.js";
import { cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { checkScopeFields, manifestScope } from "./AppScope.js";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { withFileLock, writeJsonAtomic } from "../../../../user-session-server/src/runtime-kit/index.js";
import { isDeepStrictEqual } from "node:util";
import { extractImage, keyIdOf, verifyBody, verifyPackage, verifyProvenance, verifyRotation } from "./AppImage.js";
import { kernelVerity } from "./FsVerity.js";
import { installedIconFile, isIconFile, writeInstalledIcon } from "./AppIcons.js";
import { APP_PERMISSIONS, LEGACY_PERMISSIONS, grantablePermissions } from "../permissions/AppPermissions.js";
import { checkCommands } from "../app-runtime/AppCommands.js";

export const TRUST_LEVELS = Object.freeze(["local", "store", "side-loaded"]);
export const APP_ID_PATTERN = /^[A-Za-z][A-Za-z0-9-]*(\.[A-Za-z0-9][A-Za-z0-9_-]*){2,}$/u;
const MAX_ID = 120;
const KEEP_VERSIONS = 3;

// Track which private generation was actually installed, including handovers.
// The current update pin can differ from the signer of a restored generation.
function generationOf(state) {
  if (!state.current) return null;
  return { slot: state.current, trust: state.trust, kind: state.kind,
    version: state.packageVersion ?? null, image: state.imageSha256 ?? null,
    signer: state.activePublisherKeyId ?? null };
}

/**
 * The permissions a package may declare: the grantable part of the one
 * vocabulary (permissions/AppPermissions.js), plus "clipboard" from before it (= read + write).
 * system-only is never declarable; own-data is implicit. A scope narrows: files.read:Documents.
 * `background` covers starting at login (backend startPolicy "session").
 */
export const KNOWN_PERMISSIONS = Object.freeze(Object.fromEntries([
  ...grantablePermissions().map((tag) => [tag, APP_PERMISSIONS[tag].label]),
  ...Object.keys(LEGACY_PERMISSIONS).map((name) => [name, LEGACY_PERMISSIONS[name].map((tag) => APP_PERMISSIONS[tag].label).join(" and ")]),
]));
const PERMISSION_PATTERN = /^([a-z][a-z.-]*)(:[\w./~-]{1,200})?$/u;

/** The person's data home: $XDG_DATA_HOME when set (as the session sets it), else ~/.local/share. */
export const dataHomeOf = (home, env = process.env) => (path.isAbsolute(env.XDG_DATA_HOME || "") ? env.XDG_DATA_HOME : path.join(home, ".local", "share"));
// Every function below takes `home` = that data home.
export const appsRoot = (home) => path.join(home, "appmage", "apps");
export const appDataRoot = (home) => path.join(home, "appmage", "app-data");
export const appDataFolder = (home, id) => path.join(appDataRoot(home), id);

const problem = (code, error, extra = {}) => Object.assign(new Error(error), { code, ...extra });

function checkUrl(url) {
  let parsed;
  try { parsed = new URL(String(url)); } catch { return "url: a full https address, e.g. https://notes.example.org/."; }
  if (parsed.protocol !== "https:") return "url: must be https (a web app's page is pinned to one secure origin).";
  if (parsed.username || parsed.password) return "url: must not carry a user name or password.";
  if (/[*]/u.test(parsed.hostname)) return "url: one exact host, no wildcards.";
  return null;
}

/** A web app may show its site's own icon: an https image on the host its url names. */
function webAppIcon(m) {
  if (m.kind !== "web" || typeof m.icon !== "string" || m.icon.length > 300) return false;
  try {
    const icon = new URL(m.icon);
    const site = new URL(String(m.url));
    return icon.protocol === "https:" && !icon.username && !icon.password && icon.hostname === site.hostname;
  } catch { return false; }
}

/**
 * Checks a package manifest (app.json). Returns { errors, warnings, manifest } where manifest
 * is the normalised copy; errors empty = installable as far as the manifest goes.
 * @param {object} raw
 * @param {{ grants?: string[] }} [options] permissions the person already granted (phase 3)
 */
export function checkManifest(raw, { grants = [] } = {}) {
  const errors = [];
  const warnings = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { errors: ["app.json must be a JSON object."], warnings, manifest: null };
  const m = { ...raw };
  if ("trust" in m) errors.push("trust: set by the installer from where the package came from, never by the app; remove it.");
  if (m.schemaVersion !== undefined && m.schemaVersion !== 1) errors.push("schemaVersion: 1.");
  if (typeof m.id !== "string" || !APP_ID_PATTERN.test(m.id) || m.id.length > MAX_ID) errors.push("id: reverse-DNS such as org.example.Notes (letters, digits, dashes; at least three parts).");
  else if (/^org\.appmage\./iu.test(m.id)) errors.push("id: org.appmage.* is reserved for the OS's own apps; use your own prefix, e.g. local.<name>.<App>.");
  if (typeof m.name !== "string" || !m.name.trim() || m.name.length > 64) errors.push("name: a short display name (1-64 characters).");
  if (m.icon !== undefined && !/^[a-z0-9-]{1,48}$/u.test(String(m.icon)) && !webAppIcon(m) && !isIconFile(m.icon)) {
    errors.push(m.kind === "web"
      ? "icon: the app's own icon file in the package (\"icon.svg\" or \"icon.png\"), the site's own icon: an https address on the same host as url (e.g. https://example.org/favicon-32x32.png), or a Bootstrap Icons name such as \"journal\"."
      : "icon: the app's own icon file in the package, \"icon.svg\" or \"icon.png\" (at most 64 KiB), so the dock, launcher, window frame and store show it; or a Bootstrap Icons name such as \"journal\" (those show as a generic icon).");
  }
  if (m.permissions === undefined) m.permissions = [];
  if (!Array.isArray(m.permissions)) errors.push("permissions: a list, which may be empty.");
  else {
    for (const permission of m.permissions) {
      const match = PERMISSION_PATTERN.exec(String(permission));
      if (!match || !KNOWN_PERMISSIONS[match[1]]) errors.push(`permissions: "${permission}" is not a permission (known: ${Object.keys(KNOWN_PERMISSIONS).join(", ")}).`);
    }
  }
  if (m.kind === "web") {
    const urlError = checkUrl(m.url);
    if (urlError) errors.push(urlError);
    if (m.backend !== undefined && m.backend?.mode !== "none") errors.push("backend: a web app has no backend on this computer; its page is the app.");
    if (m.launch !== undefined) errors.push("launch: a web app opens its url; remove launch.");
    // Which pages stay in the app window (AppScope.js): its website, docs and blog open in the browser.
    errors.push(...checkScopeFields(m));
  } else if (m.kind === "app") {
    errors.push(...checkScopeFields(m));
    const launch = m.launch;
    if (!launch || launch.mode !== "component" || typeof launch.component?.module !== "string" || typeof launch.component?.export !== "string") {
      errors.push("launch: {\"mode\":\"component\",\"component\":{\"module\":\"src/client/components/<Root>.js\",\"export\":\"<Root>\"}}.");
    } else if (launch.component.module.includes("..") || path.isAbsolute(launch.component.module)) {
      errors.push("launch.component.module: a path inside the package.");
    }
    const backend = m.backend || { mode: "none" };
    if (!["none", "proxy"].includes(backend.mode)) {
      errors.push(backend.mode === "session"
        ? "backend.mode \"session\": only apps in the OS image run inside the session server; use \"proxy\" (a sandboxed process of its own) or \"none\"."
        : "backend.mode: \"none\" or \"proxy\".");
    }
    if (backend.mode === "proxy" && (typeof backend.entry !== "string" || !/^(?!\/)(?!.*\.\.)[A-Za-z0-9._/-]{1,200}\.(?:js|mjs|ts)$/u.test(backend.entry))) {
      errors.push("backend.entry: the backend's start file inside the package, e.g. \"src/server/main.js\" (it imports @appmage/app-sdk/server).");
    }
    errors.push(...checkCommands(m.commands, { backendMode: backend.mode }).errors);
    if (backend.startPolicy !== undefined && !["on-demand", "session"].includes(backend.startPolicy)) errors.push("backend.startPolicy: \"on-demand\" (default) or \"session\".");
    if (backend.startPolicy === "session") {
      const declared = Array.isArray(m.permissions) && m.permissions.includes("background");
      if (!declared) errors.push("backend.startPolicy \"session\" starts the app at login: declare the \"background\" permission.");
      else if (!grants.includes("background")) {
        errors.push("backend.startPolicy \"session\" (start at login) needs the person to grant the \"background\" permission, and that prompt is not available yet. Use \"on-demand\": the backend starts when the app needs it.");
      }
    }
  } else {
    errors.push("kind: \"app\" (its own window and components) or \"web\" (a pinned https page in an OS window).");
  }
  // Tray icon and hiding into it, starting hidden (AppWindowOptions.js; Electron config names).
  errors.push(...checkWindowOptionFields(m));
  return { errors, warnings, manifest: errors.length ? null : { schemaVersion: 1, ...m } };
}

async function readJson(file) {
  return JSON.parse(await readFile(file, "utf8"));
}

async function readState(home, id) {
  return readJson(path.join(appsRoot(home), id, "state.json")).catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
}

/**
 * Whether the runtime can run this kind of package yet. A web app runs in an isolated OS
 * window today. A component app needs the app-scoped connection and sandboxed backend (app-spec
 * §7/§11, a later phase): until then it is refused, never loaded in-process.
 */
export function runtimeAvailable(manifest) {
  if (manifest.kind === "web") return { ok: true };
  // Phases 3-4: a component app opens on its own origin with an app-scoped session
  // (gateway AppOrigins), and its backend, if any, runs sandboxed (AppBackendHost).
  if (manifest.kind === "app" && ["none", "proxy", undefined].includes(manifest.backend?.mode)) return { ok: true };
  return { ok: false, code: "RUNTIME_UNAVAILABLE",
    error: "A full app with its own components can't run yet: user-installed apps reach the OS only through the app-scoped connection and sandboxed backend, which are not available yet. Build it as a widget, or as a web app if it lives on a website." };
}

/**
 * Install (or update) a package from a folder. The one install path for every non-system
 * trust level. Atomic: the new version is copied in full before `state.json` points at it;
 * the previous version stays for rollback. The data folder is created once and never replaced.
 * @param {{ home: string, folder: string, trust: string, grants?: string[] }} input
 */
export async function installPackage({ home, folder, trust, grants = [], gate = null }) {
  if (!TRUST_LEVELS.includes(trust)) throw problem("INVALID_TRUST", `trust: one of ${TRUST_LEVELS.join(", ")} (system apps come with the OS image).`);
  let raw;
  try { raw = await readJson(path.join(folder, "app.json")); } catch (error) {
    throw problem("INVALID_PACKAGE", error.code === "ENOENT" ? `app.json is missing in ${folder}.` : `app.json is not valid JSON: ${error.message}`);
  }
  const { errors, manifest } = checkManifest(raw, { grants });
  if (errors.length) throw problem("INVALID_PACKAGE", `The package is not valid: ${errors.join(" ")}`, { errors });
  const runtime = runtimeAvailable(manifest);
  if (!runtime.ok) throw problem(runtime.code, runtime.error);
  const root = path.join(appsRoot(home), manifest.id);
  return withFileLock(root, () => installFolder({ home, folder, trust, gate, manifest, root }));
}

async function installFolder({ home, folder, trust, gate, manifest, root }) {
  const existing = await readState(home, manifest.id);
  if (existing?.publisher) throw problem("ID_TAKEN", `"${manifest.id}" is installed from a signed package; only a package signed by the same publisher can update it.`);
  if (existing && existing.trust !== trust) throw problem("ID_TAKEN", `"${manifest.id}" is already installed (${existing.trust}); a ${trust} package can't take over its id.`);
  await mkdir(path.join(root, "versions"), { recursive: true, mode: 0o700 });
  const state = existing || { id: manifest.id, versions: [] };
  const version = Math.max(0, ...state.versions.map(Number)) + 1;
  const staging = path.join(root, "versions", `${version}.installing`);
  if (await stat(path.join(staging, "package.json")).catch(() => null)) {
    throw problem("BROKEN", "Complete the interrupted package installation first.");
  }
  await rm(staging, { recursive: true, force: true });
  await cp(folder, staging, { recursive: true, filter: (src) => !/(^|\/)(node_modules|\.git)(\/|$)/u.test(src) });
  const installed = { ...manifest, trust, installedAt: new Date().toISOString(), version };
  await writeFile(path.join(staging, "app.json"), JSON.stringify(installed, null, 2), { mode: 0o600 });
  await rename(staging, path.join(root, "versions", String(version)));
  const data = appDataFolder(home, manifest.id);
  const dataExisted = Boolean(await stat(data).catch(() => null));
  await mkdir(data, { recursive: true, mode: 0o700 });
  const next = { id: manifest.id, name: manifest.name, kind: manifest.kind, trust, current: version, previous: state.current ?? null, previousGeneration: generationOf(state),
    versions: [...state.versions, version].slice(-KEEP_VERSIONS), grants: state.grants || [], updated: new Date().toISOString() };
  await writeJsonAtomic(path.join(root, "state.json"), next);
  const permissions = await registerPermissions(gate, { first: !existing, appId: manifest.id, name: manifest.name, trust, permissions: manifest.permissions });
  for (const old of state.versions.filter((v) => !next.versions.includes(v))) await rm(path.join(root, "versions", String(old)), { recursive: true, force: true });
  return { app: summary(installed), replaced: state.current ?? null, dataFolder: data, dataKept: dataExisted, ...(permissions ? { permissions } : {}) };
}

// ── signed packages ──

/**
 * Tell the permission gate (permissions/PermissionGate.js, helper A) what the live version
 * declares: a first install records them (low-risk granted now, sensitive ones asked at first
 * use); an update or rollback keeps what the person decided, grants added low-risk ones and
 * leaves added sensitive ones to be asked again. `gate` is optional (tests, tools).
 */
async function registerPermissions(gate, { first, appId, name, trust, permissions }) {
  if (!gate) return null;
  return first ? gate.install({ appId, name, trust, permissions: permissions || [] }) : gate.update({ appId, name, trust, permissions: permissions || [] });
}

const SYSTEM_ID = /^org\.appmage\./iu;

/** Known-bad entries ({ id?, keyId?, imageSha256?, reason }) matching this package, or null. */
export function matchKnownBad(list, { id, keyId, imageSha256 }) {
  for (const entry of Array.isArray(list) ? list : []) {
    if (!entry || typeof entry !== "object") continue;
    const keys = ["id", "keyId", "imageSha256"].filter((k) => entry[k]);
    if (!keys.length) continue;
    const values = { id, keyId, imageSha256 };
    if (keys.every((k) => entry[k] === values[k])) return entry;
  }
  return null;
}

/** The OS's list (shipped in the image) and the person's (updated by the store later). */
export async function loadKnownBad(home, systemFile = "/usr/share/appmage/apps/known-bad.json") {
  const read = async (file) => {
    const value = await readJson(file).catch(() => null);
    return Array.isArray(value) ? value : Array.isArray(value?.entries) ? value.entries : [];
  };
  return [...(await read(systemFile)), ...(await read(path.join(appsRoot(home), "known-bad.json")))];
}

const sourcesFile = (home) => path.join(appsRoot(home), "sources.json");
/** The side-loading source of a package: its publisher key, or "unsigned". */
export const sourceOf = (body) => (body.publisher?.keyId ? `publisher:${body.publisher.keyId}` : "unsigned");

export async function listSources(home) {
  const value = await readJson(sourcesFile(home)).catch(() => null);
  return Array.isArray(value?.allowed) ? value.allowed : [];
}

/** Allow (once, until removed) installing side-loaded packages from one source. */
export async function allowSource(home, { source, name = "" }) {
  if (!/^(publisher:[0-9a-f]{32}|unsigned)$/u.test(String(source))) throw problem("INVALID_COMMAND_INPUT", "source: publisher:<key id> (from the install refusal) or unsigned.");
  await mkdir(appsRoot(home), { recursive: true, mode: 0o700 });
  const allowed = (await listSources(home)).filter((entry) => entry.source !== source);
  allowed.push({ source, name: String(name).slice(0, 120), allowedAt: new Date().toISOString() });
  await writeJsonAtomic(sourcesFile(home), { allowed });
  return { source, allowed: true };
}

export async function removeSource(home, source) {
  const allowed = await listSources(home);
  await writeJsonAtomic(sourcesFile(home), { allowed: allowed.filter((entry) => entry.source !== source) });
  return { source, allowed: false, removed: allowed.some((entry) => entry.source === source) };
}

/**
 * Whether this package may replace what is installed under its id (key pinning and squatting).
 * Throws ID_TAKEN / KEY_CHANGED; returns the publisher record to keep.
 */
export function checkPublisher(state, body, trust) {
  const incoming = body.publisher ? { keyId: body.publisher.keyId, key: body.publisher.key, name: body.publisher.name || "" } : null;
  if (!state) return incoming;
  const pinned = state.publisher || null;
  if (pinned) {
    if (!incoming) throw problem("ID_TAKEN", `"${body.id}" is installed from a signed package; an unsigned package can't replace it.`);
    if (incoming.keyId === pinned.keyId) return pinned.provenance ? { ...incoming, provenance: pinned.provenance } : incoming;
    // Managed signing, both ways between one publisher's own build and the store's copy:
    // the store copy proves (provenance) that the pinned key signed exactly this app, so it takes
    // over the pin; and the publisher whose upload the pinned store copy came from may go back.
    if (body.provenance && body.provenance.publisher?.keyId === pinned.keyId && verifyProvenance(body)) {
      return { ...incoming, provenance: pinned.keyId, handedOverFrom: pinned.keyId };
    }
    if (pinned.provenance && incoming.keyId === pinned.provenance && !body.provenance) return { ...incoming, handedOverFrom: pinned.keyId };
    const rotation = body.rotation;
    if (rotation && keyIdOf(rotation.oldKey || "") === pinned.keyId && verifyRotation({ id: body.id, oldKey: rotation.oldKey, newKey: incoming.key, signature: rotation.signature })) {
      return { ...incoming, rotatedFrom: pinned.keyId };
    }
    throw problem("KEY_CHANGED", `"${body.id}" was installed from publisher ${pinned.keyId}; this package is signed by ${incoming.keyId} and carries no key rotation signed by the original key, so it can't update it.`,
      { pinned: pinned.keyId, offered: incoming.keyId });
  }
  // Installed before keys (a folder install): only the same source class may replace it.
  if (state.trust !== trust) throw problem("ID_TAKEN", `"${body.id}" is already installed (${state.trust}); a ${trust} package can't take over its id.`);
  return incoming;
}

/**
 * Install (or update) a signed package file. The same version layout, data folder and rollback
 * as a folder install, plus: signature (unsigned only with policy.allowUnsigned), known-bad list,
 * system-id and id-squatting refusal, publisher key pinning, side-load source permission and
 * "asks first when permissions grow" (policy.acceptPermissions).
 * @param {{ home: string, file: string, trust: string, grants?: string[], verified?: object,
 *   policy?: { allowUnsigned?: boolean, isSystemId?: (id: string) => boolean, knownBad?: object[],
 *     acceptPermissions?: boolean }, mounts?: object }} input
 */
export async function installPackageFile(input) {
  const verified = input.verified || await verifyPackage(input.file);
  return withFileLock(path.join(appsRoot(input.home), verified.body.id), () => installVerified(input, verified));
}

function deviceRequest(operation, id, slot, envelope) {
  const { generation, body } = envelope;
  const { sha256, size, verityDigest } = body.image;
  return { operation, id, slot, generation, sha256, size, verityDigest };
}

// The private envelope is the write-ahead record for a device pin. Retry
// interrupted cleanup only on a mutation, never during launch or discovery.
async function discardSlot(root, id, folder, mounts) {
  const slot = Number.parseInt(folder, 10);
  if (!Number.isSafeInteger(slot) || slot <= 0 || ![String(slot), `${slot}.installing`].includes(folder)) {
    throw problem("BROKEN", "Invalid installation slot.");
  }
  const dir = path.join(root, "versions", folder);
  const envelope = await readJson(path.join(dir, "package.json")).catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (envelope?.storage === "device") {
    if (!mounts?.content) throw problem("MOUNT_UNAVAILABLE", "Device storage is unavailable.");
    await mounts.content(deviceRequest("retire", id, slot, envelope));
  }
  await rm(dir, { recursive: true, force: true });
}

async function recoverSlots(root, id, state, mounts) {
  const kept = new Set((state?.versions || []).map(String));
  const folders = await readdir(path.join(root, "versions")).catch(error => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  for (const folder of folders) {
    if (!/^[1-9][0-9]*(?:\.installing)?$/u.test(folder) || kept.has(folder)) continue;
    await discardSlot(root, id, folder, mounts);
  }
}

async function installVerified({ home, file, trust, publicStore = false, grants = [], policy = {}, mounts = null, gate = null, verity = kernelVerity }, verified) {
  if (!TRUST_LEVELS.includes(trust)) throw problem("INVALID_TRUST", `trust: one of ${TRUST_LEVELS.join(", ")} (system apps come with the OS image).`);
  const { body } = verified;
  if (!verified.signed && !policy.allowUnsigned) {
    throw problem("UNSIGNED", "This package is not signed, so it can't be installed. A developer can allow unsigned packages on this computer (create allow-unsigned).");
  }
  const bad = matchKnownBad(policy.knownBad, { id: body.id, keyId: body.publisher?.keyId, imageSha256: body.image.sha256 });
  if (bad) throw problem("KNOWN_BAD", `This package is on the known-bad list${bad.reason ? `: ${bad.reason}` : ""}. It was not installed.`);
  if (SYSTEM_ID.test(body.id) || policy.isSystemId?.(body.id)) throw problem("SYSTEM_ID", `"${body.id}" is the id of an app that comes with AppMageOS; a package can't replace it.`);
  if (!["app", "web"].includes(body.kind)) throw problem("WRONG_KIND", `A ${body.kind} package installs through its own kind, not as an app.`);
  const { errors, manifest } = checkManifest(body.manifest, { grants });
  if (errors.length) throw problem("INVALID_PACKAGE", `The package is not valid: ${errors.join(" ")}`, { errors });
  if (manifest.id !== body.id || manifest.kind !== body.kind) throw problem("INVALID_PACKAGE", "The manifest's id or kind differs from the package's.");
  const state = await readState(home, body.id);
  const publisher = checkPublisher(state, body, trust);
  if (trust === "side-loaded") {
    const source = sourceOf(body);
    const allowed = (await listSources(home)).some((entry) => entry.source === source);
    if (!allowed) {
      throw problem("SOURCE_NOT_ALLOWED", body.publisher
        ? `Packages from publisher ${body.publisher.name ? `"${body.publisher.name}" ` : ""}(key ${body.publisher.keyId}) aren't allowed on this computer yet. Ask the person whether to allow this source, then allow it and install again.`
        : "Unsigned packages aren't allowed on this computer yet. Ask the person whether to allow unsigned packages, then allow the source and install again.",
      { source, publisher: body.publisher ? { keyId: body.publisher.keyId, name: body.publisher.name || "" } : null });
    }
  }
  const runtime = runtimeAvailable(manifest);
  if (!runtime.ok) throw problem(runtime.code, runtime.error);
  const currentManifest = state?.current ? await readJson(path.join(appsRoot(home), body.id, "versions", String(state.current), "app.json")).catch(() => null) : null;
  if (currentManifest) {
    const added = (manifest.permissions || []).filter((p) => !(currentManifest.permissions || []).includes(p));
    if (added.length && !policy.acceptPermissions) {
      throw problem("PERMISSIONS_ADDED", `This update asks for more than the installed version: ${added.join(", ")}. Ask the person, then install again accepting the new permissions.`, { added });
    }
  }
  const root = path.join(appsRoot(home), body.id);
  await mkdir(path.join(root, "versions"), { recursive: true, mode: 0o700 });
  await recoverSlots(root, body.id, state, mounts);
  const prior = state || { id: body.id, versions: [] };
  // Installing a damaged app again replaces it: never keep it as the version to go back to.
  const repaired = prior.current && prior.imageSha256 === body.image.sha256 && await damagedImage(home, body.id, prior.current, verity) ? prior.current : null;
  const slot = Math.max(0, ...prior.versions.map(Number)) + 1;
  let folder = `${slot}.installing`;
  const staging = path.join(root, "versions", folder);
  await mkdir(staging, { mode: 0o700 });
  try {
    const image = path.join(staging, "image.erofs");
    await extractImage(file, verified.imageOffset, image, body.image.sha256);
    // fs-verity: the image becomes immutable and every read is checked by the kernel; Root1
    // mounts it only when the measured digest equals the signed one.
    const enabled = await verity.enable(image);
    if (enabled !== body.image.verityDigest) throw problem("BAD_PACKAGE", "The image's fs-verity digest differs from the signed one.");
    const installed = { ...manifest, trust, installedAt: new Date().toISOString(), version: slot, packageVersion: body.version };
    await writeFile(path.join(staging, "app.json"), JSON.stringify(installed, null, 2), { mode: 0o600 });
    const record = path.join(staging, "package.json");
    const envelope = { body, signature: verified.signature };
    if (publicStore && trust === "store" && verified.signed && mounts?.content) {
      const device = { ...envelope, storage: "device", generation: randomUUID().replaceAll("-", "") };
      await writeJsonAtomic(record, device);
      try {
        await mounts.content(deviceRequest("publish", body.id, slot, device));
        await rm(image);
      } catch (error) {
        // Live sessions without a persistent account cannot retain a device grant.
        if (!["NO_ACCOUNT", "PRIVATE_ONLY"].includes(error.code)) throw error;
        await writeJsonAtomic(record, envelope);
      }
    } else await writeJsonAtomic(record, envelope);
    await writeInstalledIcon(staging, body.icon);
    const version = path.join(root, "versions", String(slot));
    await rename(staging, version);
    folder = String(slot);
    // One commit per installation: everything in the version's folder and its name are on disk
    // before state.json points at it. A power cut leaves the app as it was, or installed.
    await verity.commit(version);
  } catch (error) {
    await discardSlot(root, body.id, folder, mounts);
    throw error;
  }
  const data = appDataFolder(home, body.id);
  const dataExisted = Boolean(await stat(data).catch(() => null));
  await mkdir(data, { recursive: true, mode: 0o700 });
  const next = { ...prior, id: body.id, name: manifest.name, kind: manifest.kind, trust, current: slot,
    ...(repaired ? { previous: prior.previous ?? null, previousGeneration: prior.previousGeneration } : { previous: prior.current ?? null, previousGeneration: generationOf(prior) }),
    versions: [...prior.versions.filter((v) => v !== repaired), slot].slice(-KEEP_VERSIONS), grants: prior.grants || [], publisher, packageVersion: body.version,
    imageSha256: body.image.sha256, activePublisherKeyId: publisher?.keyId || null, updated: new Date().toISOString() };
  await writeJsonAtomic(path.join(root, "state.json"), next);
  const permissions = await registerPermissions(gate, { first: !state, appId: body.id, name: manifest.name, trust, permissions: manifest.permissions });
  for (const old of prior.versions.filter((v) => !next.versions.includes(v))) {
    await mounts?.unmount?.({ id: body.id, slot: old }).catch(() => {});
    await discardSlot(root, body.id, String(old), mounts);
  }
  return { app: { ...summary({ ...manifest, trust, version: slot }), packageVersion: body.version, publisher: publisher?.keyId || null, signed: verified.signed },
    replaced: prior.current ?? null, dataFolder: data, dataKept: dataExisted, imageSize: body.image.size, ...(permissions ? { permissions } : {}) };
}

/** True when an installed private image can no longer be opened (its fs-verity data is lost). */
async function damagedImage(home, id, slot, verity) {
  const image = await installedImage(home, id, slot);
  return Boolean(image) && verity.measure(image).then(() => false, (error) => error.code === "APP_DAMAGED");
}

function installedEnvelope(home, id, slot) {
  return readJson(path.join(appsRoot(home), id, "versions", String(slot), "package.json")).catch(() => null);
}

/** The installed package's envelope body for its current (or given) version, or null. */
export async function installedPackageBody(home, id, slot) {
  const version = slot ?? (await readState(home, id))?.current;
  return version ? (await installedEnvelope(home, id, version))?.body || null : null;
}

/** The provider may reuse only a verified generation belonging to this account. */
export async function installedUpdateSource(home, id, mounts) {
  const state = await readState(home, id);
  if (!state?.current) return {};
  const envelope = await installedEnvelope(home, id, state.current);
  const body = envelope?.body;
  if (!body) return {};
  if (envelope.storage !== "device") return { body, file: await installedImage(home, id, state.current) };
  checkDeviceGeneration(state, id, envelope);
  if (!mounts?.readImage) throw problem("MOUNT_UNAVAILABLE", "Device update source unavailable.");
  return { body, stream: mounts.readImage(deviceRequest("verify", id, state.current, envelope)) };
}

function checkDeviceGeneration(state, id, envelope) {
  const body = envelope.body;
  if (state.trust !== "store" || !body?.publisher?.keyId || body.id !== id || body.kind !== state.kind ||
      body.version !== state.packageVersion || body.image?.sha256 !== state.imageSha256 ||
      body.publisher.keyId !== state.activePublisherKeyId || !verifyBody(body, envelope.signature)) {
    throw problem("BROKEN", "The installed Store generation does not match its signed record.");
  }
}

/** Where an installed version's image is (null for a folder install). */
export async function installedImage(home, id, slot) {
  const file = path.join(appsRoot(home), id, "versions", String(slot), "image.erofs");
  return (await stat(file).catch(() => null)) ? file : null;
}

/**
 * The one place helpers ask "where are this app's files?" (hand-off to the gateway and the
 * backend host). Refuses a disabled or known-bad app (and disables a known-bad one: kill
 * switch, data kept). For an image install it asks Root1 to mount it (read-only, nodev,
 * nosuid) and returns the mount; for a folder install, the folder.
 * @returns {Promise<{ id: string, root: string, version: number, packageVersion?: string, image: boolean, trust: string }>}
 */
export async function installedAppRoot({ home, id, mounts = null, knownBad = [], onKilled = null }) {
  if (!APP_ID_PATTERN.test(String(id || ""))) throw problem("INVALID_COMMAND_INPUT", "Unknown app id.");
  const state = await readState(home, id);
  if (!state?.current) throw problem("NOT_FOUND", `No installed app "${id}".`);
  if (state.disabled) throw problem("APP_DISABLED", `"${state.name || id}" is turned off${state.disabled.reason ? `: ${state.disabled.reason}` : ""}. Its data is kept.`, { disabled: state.disabled });
  const envelope = await installedEnvelope(home, id, state.current);
  const body = envelope?.body;
  const bad = matchKnownBad(knownBad, { id, keyId: body?.publisher?.keyId || state.publisher?.keyId, imageSha256: body?.image?.sha256 });
  if (bad) {
    const result = await disablePackage({ home, id, reason: bad.reason || "on the known-bad list", by: "known-bad", mounts });
    await onKilled?.(result);
    throw problem("APP_DISABLED", `"${state.name || id}" was turned off: ${bad.reason || "it is on the known-bad list"}. Its data is kept.`, { disabled: result.disabled });
  }
  if (envelope?.storage === "device") {
    // This private hint grants no access. Root1 checks the account's own
    // device approval and measures the descriptor for the signed generation.
    checkDeviceGeneration(state, id, envelope);
  } else if (!await installedImage(home, id, state.current)) {
    if (body || state.imageSha256 || state.packageVersion) {
      throw problem("BROKEN", "The installed app image is missing. Reinstall the app.");
    }
    return { id, root: path.join(appsRoot(home), id, "versions", String(state.current)), version: state.current, image: false, trust: state.trust };
  }
  if (!mounts) throw problem("MOUNT_UNAVAILABLE", "The app's image can't be mounted here.");
  if (!body?.image?.verityDigest) throw problem("BROKEN", `"${id}" has an image but no signed fs-verity digest; reinstall it.`);
  const mounted = await mounts.mount({ id, slot: state.current, verityDigest: body.image.verityDigest });
  return { id, root: mounted.path, version: state.current, packageVersion: body?.version, image: true, trust: state.trust };
}

/** Kill switch: turn an app off (it won't start; unmounted), keep its data, say why. */
export async function disablePackage({ home, id, reason = "", by = "person", mounts = null }) {
  const state = await readState(home, id);
  if (!state) throw problem("NOT_FOUND", `No installed app "${id}".`);
  const disabled = { reason: String(reason).slice(0, 400), by, at: new Date().toISOString() };
  await writeJsonAtomic(path.join(appsRoot(home), id, "state.json"), { ...state, disabled });
  for (const slot of state.versions) await mounts?.unmount?.({ id, slot }).catch(() => {});
  return { id, name: state.name, disabled, dataKept: true, dataFolder: appDataFolder(home, id) };
}

export async function enablePackage({ home, id }) {
  const state = await readState(home, id);
  if (!state) throw problem("NOT_FOUND", `No installed app "${id}".`);
  const next = { ...state };
  delete next.disabled;
  await writeJsonAtomic(path.join(appsRoot(home), id, "state.json"), next);
  return { id, enabled: true };
}

/** Point the app back at its previous version (its data folder is untouched). */
export function rollbackPackage(input) {
  return withFileLock(path.join(appsRoot(input.home), input.id), () => rollbackLocked(input));
}

async function rollbackLocked({ home, id, mounts = null, gate = null, verity = kernelVerity }) {
  const state = await readState(home, id);
  if (!state) throw problem("NOT_FOUND", `No installed app "${id}".`);
  if (!state.previous || !state.versions.includes(state.previous)) throw problem("NO_PREVIOUS", `"${id}" has no earlier version to go back to.`);
  const slot = path.join(appsRoot(home), id, "versions", String(state.previous));
  const manifest = await readJson(path.join(slot, "app.json")).catch(() => null);
  if (manifest?.id !== id || manifest.version !== state.previous || !TRUST_LEVELS.includes(manifest.trust)) {
    throw problem("BROKEN", "The previous app manifest is missing or inconsistent.");
  }
  // Roll back the active generation metadata together. The update key stays
  // pinned even when the earlier package predates a publisher key rotation.
  const next = { ...state, current: state.previous, previous: state.current, previousGeneration: generationOf(state),
    name: manifest.name, kind: manifest.kind, trust: manifest.trust, updated: new Date().toISOString() };
  const image = await installedImage(home, id, state.previous);
  if (manifest.packageVersion || image) {
    const envelope = await readJson(path.join(slot, "package.json")).catch(() => null);
    const body = envelope?.body;
    const expected = body && checkManifest(body.manifest, { grants: state.grants }).manifest;
    if (!expected || body.id !== id || body.kind !== manifest.kind || body.version !== manifest.packageVersion ||
        !isDeepStrictEqual(manifest, { ...expected, trust: manifest.trust, version: state.previous,
          installedAt: manifest.installedAt, packageVersion: body.version }) ||
        !body.image?.sha256 || ((body.publisher || envelope.signature != null) && !verifyBody(body, envelope.signature)) ||
        (envelope.storage === "device"
          ? image || manifest.trust !== "store" || !body.publisher || !mounts?.content
          : !image || await verity.measure(image) !== body.image.verityDigest)) {
      throw problem("BROKEN", "The previous app image or package record is missing or inconsistent.");
    }
    if (envelope.storage === "device") await mounts.content(deviceRequest("verify", id, state.previous, envelope));
    next.packageVersion = body.version;
    next.imageSha256 = body.image.sha256;
    next.activePublisherKeyId = body.publisher?.keyId || null;
  } else {
    delete next.packageVersion;
    delete next.imageSha256;
    delete next.activePublisherKeyId;
  }
  if (!isDeepStrictEqual(state.previousGeneration, generationOf(next))) {
    throw problem("BROKEN", "The previous installation no longer matches its recorded generation.");
  }
  await writeJsonAtomic(path.join(appsRoot(home), id, "state.json"), next);
  const permissions = await registerPermissions(gate, { first: false, appId: id, name: manifest.name, trust: next.trust, permissions: manifest.permissions });
  return { id, current: next.current, previous: next.previous, ...(permissions ? { permissions } : {}) };
}

/**
 * Uninstall. `keepData` is required: the person is asked whether to keep the app's data.
 * Kept data is reused if the app is installed again.
 */
export async function uninstallPackage(input) {
  if (!APP_ID_PATTERN.test(String(input.id || ""))) throw problem("INVALID_COMMAND_INPUT", "Unknown app id.");
  return withFileLock(path.join(appsRoot(input.home), input.id), () => uninstallLocked(input));
}

async function uninstallLocked({ home, id, keepData, mounts = null, gate = null, expectedStore }) {
  if (typeof keepData !== "boolean") throw problem("ASK_KEEP_DATA", "Ask the person whether to keep this app's data (its saved files and settings), then pass keepData true or false.");
  if (!APP_ID_PATTERN.test(String(id || ""))) throw problem("INVALID_COMMAND_INPUT", "Unknown app id.");
  const root = path.join(appsRoot(home), id);
  if (!(await stat(root).catch(() => null))) throw problem("NOT_FOUND", `No installed app "${id}".`);
  const state = await readState(home, id);
  if (expectedStore) {
    const record = state || await readJson(path.join(root, "removing.json")).catch(error => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    // Recheck inside the package lock. A rollback may have selected an
    // earlier version than the last download recorded by the Store.
    if (expectedStore.resume !== !state || record?.id !== id || record.trust !== "store" ||
        record.kind !== expectedStore.kind || !expectedStore.keyId ||
        (record.activePublisherKeyId ?? record.publisher?.keyId) !== expectedStore.keyId ||
        (state && record.packageVersion !== expectedStore.version)) {
      throw problem("NOT_FOUND", "No matching Store installation for this account.");
    }
  }
  for (const slot of state?.versions || []) await mounts?.unmount?.({ id, slot }).catch(() => {});
  // Withdraw visibility before dropping any pins. Retrying removal can
  // still read every surviving generation from its own envelope.
  if (state) await rename(path.join(root, "state.json"), path.join(root, "removing.json"));
  await recoverSlots(root, id, null, mounts);
  await rm(root, { recursive: true, force: true });
  await gate?.remove?.(id);
  if (!keepData) await rm(appDataFolder(home, id), { recursive: true, force: true });
  return { removed: id, dataKept: keepData, ...(keepData ? { dataFolder: appDataFolder(home, id) } : {}) };
}

const summary = (m) => ({ id: m.id, name: m.name, kind: m.kind, trust: m.trust, icon: m.icon || (m.kind === "web" ? "globe" : "app"),
  permissions: m.permissions || [], version: m.version, ...(m.kind === "web" ? { url: m.url } : {}), ...(manifestScope(m) ? { scope: manifestScope(m) } : {}),
  ...(Object.keys(manifestWindowOptions(m)).length ? { windowOptions: manifestWindowOptions(m) } : {}) });

/** Every installed package's current manifest (a broken one is reported, not hidden). */
export async function listPackages(home) {
  const names = await readdir(appsRoot(home)).catch(() => []);
  const out = [];
  for (const id of names.sort()) {
    const state = await readState(home, id);
    if (!state) continue;
    const versionDir = path.join(appsRoot(home), id, "versions", String(state.current));
    const manifest = await readJson(path.join(versionDir, "app.json")).catch(() => null);
    // The app's own icon file (AppIcons.js); a Bootstrap name or none falls back to a generic one.
    const iconFile = manifest ? await installedIconFile(versionDir, manifest) : null;
    out.push(manifest ? { ...summary(manifest), ...(iconFile ? { icon: iconFile } : isIconFile(manifest.icon) ? { icon: "app" } : {}), previous: state.previous ?? null,
      ...(manifest.packageVersion ? { packageVersion: manifest.packageVersion, publisher: state.activePublisherKeyId ?? state.publisher?.keyId ?? null } : {}),
      ...(state.disabled ? { disabled: state.disabled } : {}) } : { id, broken: true, error: "The installed version is missing." });
  }
  return out;
}

/**
 * Registry entries for installed packages the runtime can launch: a web app opens its pinned
 * page; a component app opens on its own origin (launchMode "external", OsDesktopRoot).
 */
export async function registryEntries(home) {
  return (await listPackages(home)).filter((app) => !app.broken && !app.disabled && (app.kind === "web" || app.kind === "app")).map((app) => (app.kind === "web"
    ? { id: app.id, name: app.name, icon: app.icon, launchMode: "web", url: app.url, trust: app.trust,
      category: "Web", userInstalled: true, width: 1180, height: 780, ...(app.scope ? { scope: app.scope } : {}), ...(app.windowOptions ? { windowOptions: app.windowOptions } : {}) }
    : { id: app.id, name: app.name, icon: app.icon, launchMode: "external", trust: app.trust,
      category: "Installed", userInstalled: true, width: 960, height: 680, ...(app.scope ? { scope: app.scope } : {}), ...(app.windowOptions ? { windowOptions: app.windowOptions } : {}) }));
}
