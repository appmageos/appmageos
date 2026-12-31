// Desktop widgets and panel applets that a person or the Assistant writes.
//
// An extension is a folder with extension.json and one self-contained HTML file:
//   extension.json  {"id":"pomodoro","name":"Pomodoro","kind":"widget","entry":"index.html",
//                    "icon":"hourglass","size":{"w":300,"h":200}}
// It runs in a sandboxed iframe (scripts only, opaque origin: no page, cookies or RPC of the
// desktop) under a policy that allows no network, so a written widget can draw and count but
// can't reach anything. Installed copies live in ~/.config/appmage/extensions/<id>/; where an
// applet sits in the panel is the "user-extensions" settings group.
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { changeDesktopAsset, readDesktopAsset } from "../creations/DesktopAssets.js";
import { isPassing, recoverFolders, replaceFolder } from "../helpers/replace-folder.js";

export const KINDS = new Set(["widget", "applet"]);
export const ID_PATTERN = /^[a-z0-9][a-z0-9-]{1,47}$/u;
export const MAX_HTML_BYTES = 256 * 1024;
export const SECTIONS = new Set(["left", "center", "right"]);
export const SETTINGS_GROUP = "user-extensions";
const MANIFEST = "extension.json";

// Applied in front of the extension's own markup. A second policy in the markup can only narrow
// this one: CSP policies combine, so nothing an extension writes can allow the network.
export const EXTENSION_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:";

// Live data the desktop pushes into an extension that declares it ("channels" in extension.json):
// it has no network itself. The frame receives it through window.appmage.on(channel, fn) (or the
// "appmage-data" event); the value is re-sent whenever it changes and once when the frame loads.
export const DATA_CHANNELS = Object.freeze({
  weather: "{ location, temperature, apparent, high, low, humidity, wind, code, condition, isDay, updatedAt } for the desktop's weather place (°C, km/h)",
});

// Injected ahead of the extension's own markup: the one receiver for the desktop's messages. It
// accepts messages only from the parent (the desktop) and only of the data shape.
const DATA_RECEIVER = `<script>(()=>{const h=new Map(),last=new Map();`
  + `window.appmage=Object.freeze({on(c,f){if(typeof f!=="function")return;if(!h.has(c))h.set(c,[]);h.get(c).push(f);if(last.has(c))try{f(last.get(c))}catch(e){}}});`
  + `addEventListener("message",e=>{if(e.source!==parent)return;const m=e.data;if(!m||m.appmage!=="data"||typeof m.channel!=="string")return;`
  + `last.set(m.channel,m.data);for(const f of h.get(m.channel)||[])try{f(m.data)}catch(x){}`
  + `dispatchEvent(new CustomEvent("appmage-data",{detail:{channel:m.channel,data:m.data}}))});})();</script>`;

export const extensionsRoot = (home) => path.join(home, ".config", "appmage", "extensions");

const problem = (code, error, extra = {}) => Object.assign(new Error(error), { code, ...extra });

/** The folder a person named, resolved inside their home; never outside it. */
export function resolveInHome(home, folder) {
  const raw = String(folder || "").replace(/^~(?=\/|$)/u, home).replace(/^\$HOME(?=\/|$)/u, home);
  const full = path.resolve(home, raw);
  if (full !== home && !full.startsWith(`${home}${path.sep}`)) throw problem("OUTSIDE_HOME", "The extension folder must be inside your home folder.");
  return full;
}

/** Checks a manifest object and its HTML text; returns { errors, warnings } (empty = valid). */
export function checkExtension(manifest, html, { metadataOnly = false } = {}) {
  const errors = [];
  const warnings = [];
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) return { errors: [`${MANIFEST} must be a JSON object.`], warnings };
  if (!ID_PATTERN.test(String(manifest.id || ""))) errors.push("id: 2-48 characters, lowercase letters, digits and dashes, starting with a letter or digit.");
  if (typeof manifest.name !== "string" || !manifest.name.trim() || manifest.name.length > 64) errors.push("name: a short display name (1-64 characters).");
  if (!KINDS.has(manifest.kind)) errors.push(`kind: "widget" (on the desktop) or "applet" (in the panel).`);
  const entry = String(manifest.entry || "index.html");
  if (!/^[\w.-]+\.html?$/u.test(entry)) errors.push("entry: the HTML file's name in the same folder, e.g. index.html.");
  if (manifest.icon !== undefined && !/^[a-z0-9-]{1,48}$/u.test(String(manifest.icon))) errors.push("icon: a Bootstrap Icons name such as \"hourglass\".");
  if (manifest.channels !== undefined) {
    const bad = Array.isArray(manifest.channels) ? manifest.channels.filter((c) => !Object.hasOwn(DATA_CHANNELS, c)) : null;
    if (!bad || bad.length) errors.push(`channels: a list of the live data it receives, from: ${Object.keys(DATA_CHANNELS).join(", ")}.`);
  }
  if (/os-channel-message|postMessage\s*\(/u.test(String(html || "")) && !/appmage\.on\s*\(|appmage-data/u.test(String(html || "")))
    warnings.push(`Live data arrives through appmage.on("<channel>", (data) => ...) for a channel declared in "channels"; nothing else is sent.`);
  const size = manifest.size;
  if (size !== undefined) {
    const max = manifest.kind === "applet" ? { w: 240, h: 64 } : { w: 900, h: 700 };
    if (!size || typeof size !== "object" || !Number.isFinite(size.w) || !Number.isFinite(size.h) || size.w < 24 || size.h < 16 || size.w > max.w || size.h > max.h)
      errors.push(`size: {"w","h"} in pixels, at most ${max.w}x${max.h} for ${manifest.kind || "this kind"}.`);
  }
  if (metadataOnly) return { errors, warnings };
  if (typeof html !== "string") errors.push(`${entry} is missing next to ${MANIFEST}.`);
  else {
    if (Buffer.byteLength(html) > MAX_HTML_BYTES) errors.push(`${entry} is larger than ${MAX_HTML_BYTES / 1024} KB; inline only what it needs.`);
    if (!html.trim()) errors.push(`${entry} is empty.`);
    // Not errors: the policy blocks them, but the extension would silently show nothing.
    if (/<(script|link|img|iframe)\b[^>]*\b(src|href)\s*=\s*["']?(https?:|\/\/)/iu.test(html) || /\bfetch\s*\(\s*["'`]https?:/iu.test(html))
      warnings.push("It loads something from the network. Extensions have no network access: inline scripts, styles and images (data: URLs).");
    if (/<script\b[^>]*\bsrc\s*=/iu.test(html)) warnings.push("A <script src> can't load (no files beside the entry are served); put the script inline.");
    if (/\b(localStorage|sessionStorage|indexedDB|document\.cookie)\b/u.test(html)) warnings.push("Storage APIs aren't available in the sandbox; keep state in memory.");
  }
  return { errors, warnings };
}

/** The markup the desktop puts in the iframe: the network policy and theme colours first. */
export function wrapExtensionHtml(html, themeCss = "") {
  const head = `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${EXTENSION_CSP}">${themeCss ? `<style>${themeCss}</style>` : ""}${DATA_RECEIVER}`;
  return `<!doctype html><html><head>${head}</head><body>${html}</body></html>`;
}

/** Where the desktop loads one extension's frame. A page of its own, with its own policy, so the
 * desktop's stricter one (no inline scripts) stays the desktop's. */
export const FRAME_PATH = "/api/extensions/frame";
export const extensionFrameUrl = (id, themeCss = "") => `${FRAME_PATH}?${new URLSearchParams({ id, theme: themeCss })}`;

/** Answers FRAME_PATH: the wrapped markup, sandboxed even when it is opened outside the desktop. */
export function extensionFrameHandler({ home, packages, log }) {
  return async (req, res) => {
    // The same for every answer, errors included.
    res.set("Content-Security-Policy", `sandbox allow-scripts; ${EXTENSION_CSP}`);
    res.set("X-Content-Type-Options", "nosniff");
    res.set("Cache-Control", "no-store");
    const id = String(req.query?.id || ""), theme = String(req.query?.theme || "");
    if (!ID_PATTERN.test(id) || theme.length > 8192) return res.status(400).send("Bad request");
    let page;
    try { page = await readInstalled(await home(), id, await packages()); } catch (error) {
      log?.warn?.("Extension frame not available", { id, error: error?.message });
      return res.status(404).send("Not found");
    }
    res.set("Content-Type", "text/html; charset=utf-8");
    return res.send(wrapExtensionHtml(page.html, theme.replace(/<\/?style/giu, "")));
  };
}

async function readFolder(folder) {
  let manifest;
  try {
    manifest = JSON.parse(await readFile(path.join(folder, MANIFEST), "utf8"));
  } catch (error) {
    return { manifest: null, html: null, readError: error.code === "ENOENT" ? `${MANIFEST} is missing in ${folder}.` : `${MANIFEST} is not valid JSON: ${error.message}` };
  }
  const entry = String(manifest?.entry || "index.html");
  let html = null;
  if (/^[\w.-]+\.html?$/u.test(entry)) {
    try { html = await readFile(path.join(folder, entry), "utf8"); }
    catch (error) {
      if (error.code !== "ENOENT") return { manifest, html, readError: error.message };
    }
  }
  return { manifest, html, entry };
}

/** Validate a folder: the same checks install runs, nothing written. */
export async function validateFolder(home, folder, options) {
  const { contents, ...result } = await inspectFolder(home, folder, options);
  return result;
}

async function inspectFolder(home, folder, { trusted = false } = {}) {
  // trusted: a folder the OS itself prepared (a creation project, a verified package unpacked to
  // staging), not one a person or agent named; only those may be outside the home folder.
  const dir = trusted ? path.resolve(String(folder)) : resolveInHome(home, folder);
  const info = await stat(dir).catch(() => null);
  if (!info?.isDirectory()) return { ok: false, folder: dir, errors: [`No folder at ${dir}.`], warnings: [] };
  const contents = await readFolder(dir);
  const { manifest, html, readError } = contents;
  if (readError) return { ok: false, folder: dir, errors: [readError], warnings: [] };
  const { errors, warnings } = checkExtension(manifest, html);
  return { ok: errors.length === 0, folder: dir, contents, errors, warnings, ...(errors.length ? {} : { extension: summary(manifest) }) };
}

const summary = (m) => ({ id: m.id, name: m.name, kind: m.kind, icon: m.icon || (m.kind === "applet" ? "puzzle" : "puzzle"), ...(m.size ? { size: { w: m.size.w, h: m.size.h } } : {}),
  ...(Array.isArray(m.channels) && m.channels.length ? { channels: m.channels.filter((c) => Object.hasOwn(DATA_CHANNELS, c)) } : {}) });

/** Every installed extension (a broken folder is reported, not hidden). */
export async function listInstalled(home) {
  const root = extensionsRoot(home);
  await recoverFolders(root);
  const names = (await readdir(root).catch(() => [])).filter((name) => !isPassing(name));
  const out = [];
  for (const name of names.sort()) {
    const { manifest, html, readError } = await readFolder(path.join(root, name));
    const { errors } = readError ? { errors: [readError] } : checkExtension(manifest, html, { metadataOnly: Boolean(manifest?.appmageAsset && html === null) });
    out.push(errors.length || manifest?.id !== name ? { id: name, broken: true, errors: errors.length ? errors : ["The folder name differs from the manifest id."] } : summary(manifest));
  }
  return out;
}

/** Copy a validated folder's manifest and entry into the installed root (an update replaces). */
export async function installFolder(home, folder, options = {}) {
  const checked = await inspectFolder(home, folder, options);
  if (!checked.ok) throw problem("INVALID_EXTENSION", `The extension is not valid: ${checked.errors.join(" ")}`, { errors: checked.errors, warnings: checked.warnings });
  const { manifest, entry, html } = checked.contents;
  if (options.expected && (manifest.id !== options.expected.id || manifest.kind !== options.expected.kind)) {
    throw problem("BAD_PACKAGE", "The extension ID or kind differs from the creation.");
  }
  const target = path.join(extensionsRoot(home), manifest.id);
  if (path.resolve(checked.folder) === path.resolve(target)) throw problem("INVALID_EXTENSION", "That folder is already the installed copy; edit a working folder and install from there.");
  // Widgets and applets share one installation directory per ID. A
  // different kind has a separate publisher record and cannot replace it.
  if (options.expected) {
    const existing = await readFolder(target);
    if (existing.manifest && existing.manifest.kind !== manifest.kind) {
      throw problem("ID_TAKEN", "Another kind of desktop extension is installed with this ID.");
    }
  }
  if (Object.hasOwn(manifest, "appmageAsset")) throw problem("BAD_PACKAGE", "Reserved extension metadata.");
  const data = Buffer.from(html);
  const source = options.publicPackage && { data, envelope: options.publicPackage, signed: options.publicPackage.body.files.find(([file]) => file === entry) };
  const marker = path.join(target, MANIFEST);
  return changeDesktopAsset({ packages: options.packages, kind: manifest.kind, id: manifest.id, marker, source }, async ref => {
    const staging = target + ".installing";
    await rm(staging, { recursive: true, force: true });
    await mkdir(staging, { recursive: true, mode: 0o700 });
    try {
      await writeFile(path.join(staging, MANIFEST), JSON.stringify(ref ? { ...manifest, appmageAsset: ref } : manifest), { mode: 0o600 });
      if (!ref) await writeFile(path.join(staging, entry), data, { mode: 0o600 });
      const replaced = Boolean(await stat(target).catch(() => null));
      await replaceFolder(target, staging);
      return { extension: summary(manifest), replaced, warnings: checked.warnings, path: target };
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  });
}

/** The installed markup for the desktop to show, wrapped in the sandbox policy. */
export async function readInstalled(home, id, packages = null) {
  if (!ID_PATTERN.test(String(id || ""))) throw problem("INVALID_COMMAND_INPUT", "Unknown extension id.");
  await recoverFolders(extensionsRoot(home));
  const { manifest, html: local, readError } = await readFolder(path.join(extensionsRoot(home), id));
  if (readError) throw problem("NOT_FOUND", `No installed extension "${id}".`);
  if (manifest?.id !== id) throw problem("INVALID_EXTENSION", "Extension identity has changed.");
  const html = local ?? (manifest.appmageAsset && packages
    ? await readDesktopAsset(packages, manifest.kind, id, manifest.appmageAsset) : null);
  const { errors } = checkExtension(manifest, html);
  if (errors.length) throw problem("INVALID_EXTENSION", errors.join(" "));
  return { extension: summary(manifest), html, manifest };
}

export async function removeInstalled(home, id, packages = null) {
  if (!ID_PATTERN.test(String(id || ""))) throw problem("INVALID_COMMAND_INPUT", "Unknown extension id.");
  const target = path.join(extensionsRoot(home), id);
  if (!(await stat(target).catch(() => null))) throw problem("NOT_FOUND", `No installed extension "${id}".`);
  const { manifest } = await readFolder(target);
  const remove = async () => {
    await rm(target, { recursive: true, force: true });
    return { removed: id };
  };
  if (!KINDS.has(manifest?.kind)) return remove();
  return changeDesktopAsset({ packages, kind: manifest.kind, id, marker: path.join(target, MANIFEST) }, remove);
}
