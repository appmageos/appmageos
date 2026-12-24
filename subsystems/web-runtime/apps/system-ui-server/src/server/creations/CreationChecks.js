// The run check for a creation (app-spec §11). Every theme, widget, panel applet,
// experience and app the Assistant builds is a project; its `creation/` folder holds what gets
// deployed, described by creation.json:
//   {"kind":"theme"|"widget"|"applet"|"experience"|"app", "id":"...", "name":"...",
//    "request":"what the person asked for, in their words"}
// and the kind's own files:
//   theme       theme.json (id, name, osPreset, ux, tokens.light, tokens.dark)
//   widget      extension.json + its one HTML file (kind "widget")
//   applet      extension.json + its one HTML file (kind "applet")
//   experience  entrypoint.js (an ExperienceSDK EntryPoint); creation.json adds title, category
//   app         app.json (kind "app" or "web", app-spec §2) and its files
//
// The check is fast (a few seconds) and every failure carries an exact reason the agent can fix.
// It writes nothing except screenshots under the project's artifacts/check/.
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { parse as parseJs } from "@babel/parser";
import { checkExtension, ID_PATTERN as EXTENSION_ID, wrapExtensionHtml } from "../desktop/UserExtensions.js";
import { THEME_ID, checkThemeAssets } from "../services/ThemeService.js";
import { checkManifest, runtimeAvailable } from "./AppPackages.js";
import { isIconFile, readPackageIcon } from "./AppIcons.js";
import { fileURLToPath } from "node:url";
import { definedTokens, lintText, unknownTokens } from "./UiKitLint.js";
import { COMPLIANCE_BAR, scoreApp } from "./AppCompliance.js";
import { localOrigin, siteFetch } from "./AppScope.js";


/** The text of the first {...} object literal at or after `from` (braces balanced, strings skipped). */
function firstObjectLiteral(text, from) {
  const start = text.indexOf("{", from);
  if (start < 0) return "";
  let depth = 0, quote = null;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) { if (ch === "\\") i += 1; else if (ch === quote) quote = null; continue; }
    if (ch === "\"" || ch === "'" || ch === "`") quote = ch;
    else if (ch === "{") depth += 1;
    else if (ch === "}" && --depth === 0) return text.slice(start, i + 1);
  }
  return text.slice(start);
}

export const CREATION_FILE = "creation.json";
export const KINDS = Object.freeze(["theme", "widget", "applet", "experience", "app"]);
export function validContentId(kind, id) {
  return typeof id === "string" && (kind === "theme" ? THEME_ID : EXTENSION_ID).test(id);
}
const ENTRYPOINT_CATEGORIES = new Set(["object-centric", "control-heavy", "immersive", "presentation"]);
const MAX_LINT = 12;

const step = (name, ok, detail = "") => ({ step: name, ok, ...(detail ? { detail } : {}) });

async function readJson(file) {
  try {
    return { value: JSON.parse(await readFile(file, "utf8")) };
  } catch (error) {
    return { error: error.code === "ENOENT" ? `${path.basename(file)} is missing.` : `${path.basename(file)} is not valid JSON: ${error.message}` };
  }
}

/** creation.json, checked. */
export async function readCreation(folder) {
  const { value, error } = await readJson(path.join(folder, CREATION_FILE));
  if (error) return { errors: [`${error} Every creation's folder starts with ${CREATION_FILE}: {"kind","id","name","request"}.`] };
  const errors = [];
  if (!KINDS.includes(value.kind)) errors.push(`${CREATION_FILE} kind: one of ${KINDS.join(", ")}.`);
  const idOk = value.kind === "app" ? typeof value.id === "string" && value.id.length <= 120 : validContentId(value.kind, value.id);
  if (!idOk) errors.push(`${CREATION_FILE} id: ${value.kind === "app" ? "the app.json id" : "lowercase letters, digits and dashes"}.`);
  if (typeof value.name !== "string" || !value.name.trim()) errors.push(`${CREATION_FILE} name: the name the person sees.`);
  if (typeof value.request !== "string" || !value.request.trim()) errors.push(`${CREATION_FILE} request: what the person asked for, in their words (the review checks against it).`);
  return errors.length ? { errors } : { creation: value };
}

/** CSS custom properties for one mode of a theme's tokens. */
export function tokensCss(tokens = {}) {
  const body = Object.entries(tokens || {}).filter(([k, v]) => /^--[\w-]+$/u.test(k) && typeof v === "string" && !/[;{}<>]/u.test(v)).map(([k, v]) => `${k}:${v}`).join(";");
  return `:root{${body}}`;
}

function themePreviewHtml(name, tokens) {
  return `<!doctype html><html><head><meta charset="utf-8"><style>${tokensCss(tokens)}
body{margin:0;background:var(--os-surface-0);color:var(--os-text-primary);font:15px system-ui,sans-serif}
.win{margin:24px;border-radius:var(--os-radius-lg,12px);background:var(--os-surface-1);box-shadow:var(--os-shadow-md,none);overflow:hidden}
.bar{padding:10px 16px;background:var(--os-surface-2);font-weight:600}.body{padding:16px}
.sub{color:var(--os-text-secondary)}.btn{display:inline-block;margin-top:12px;padding:8px 14px;border-radius:var(--os-radius-md,8px);background:var(--os-accent-default);color:var(--os-text-on-accent,#fff)}
.card{margin-top:12px;padding:12px;border-radius:var(--os-radius-md,8px);background:var(--os-surface-0);border:1px solid var(--os-border-subtle,transparent)}
</style></head><body><div class="win"><div class="bar">${name.replace(/[<>&]/gu, "")} — Files</div><div class="body">
<div>Primary text: Documents, Pictures, Projects</div><div class="sub">Secondary text: 12 items, 3 selected</div>
<span class="btn">Accent button</span><div class="card">A card on the window surface<div class="sub">with a second line</div></div></div></div></body></html>`;
}

// The tokens the OS theme defines, for the unknown-token check (read once).
const THEME_FILE = fileURLToPath(new URL("../../client/assets/themes.css", import.meta.url));
let themeTokens = null;
export async function knownThemeTokens() {
  return (themeTokens ||= readFile(THEME_FILE, "utf8").then(definedTokens, () => null));
}

async function lintFindings(text, file) {
  const known = await knownThemeTokens();
  const findings = [...lintText(text, { file, limit: MAX_LINT }), ...(known ? unknownTokens(text, known, { file, limit: MAX_LINT }) : [])];
  return findings.slice(0, MAX_LINT).map((f) => `${f.file}:${f.line} ${f.fix} (found "${f.text}").`);
}

function parseModule(source, file) {
  try {
    parseJs(source, { sourceType: "module", plugins: ["classProperties", "classPrivateProperties", "decorators-legacy", "topLevelAwait"], errorRecovery: false });
    return null;
  } catch (error) {
    return `${file} does not parse: ${error.message}`;
  }
}

async function listFiles(dir, rel = "", out = []) {
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const relPath = path.join(rel, entry.name);
    if (entry.isDirectory()) await listFiles(path.join(dir, entry.name), relPath, out);
    else if (out.length < 400) out.push(relPath);
  }
  return out;
}

/**
 * Run the check for one creation folder.
 * @param {string} folder the project's creation/ folder
 * @param {{ themes: object, themeTokens: (mode:"light"|"dark")=>Promise<object>, render?: Function,
 *   experience?: { liveCheck: Function }, fetch?: Function, artifacts: string }} deps
 */
export async function runCheck(folder, deps) {
  const started = Date.now();
  const read = await readCreation(folder);
  if (!read.creation) return finish({ ok: false, kind: null, id: null, steps: [step("creation.json", false)], errors: read.errors, warnings: [] }, started);
  const { creation } = read;
  const result = { ok: false, kind: creation.kind, id: creation.id, name: creation.name, steps: [step("creation.json", true)], errors: [], warnings: [], screenshots: null, files: [] };
  const checker = { theme: checkTheme, widget: checkExtensionCreation, applet: checkExtensionCreation, experience: checkExperience, app: checkApp }[creation.kind];
  try {
    await checker(folder, creation, deps, result);
  } catch (error) {
    result.errors.push(`The check could not finish: ${error.message}`);
  }
  result.ok = result.errors.length === 0;
  return finish(result, started);
}

function finish(result, started) {
  return { ...result, ms: Date.now() - started };
}

async function screenshotsFor(deps, pages, result, { required }) {
  if (!deps.render) {
    if (required) result.errors.push("The headless renderer is not available here, so it could not be seen running.");
    return null;
  }
  await mkdir(deps.artifacts, { recursive: true });
  let rendered;
  try {
    rendered = await deps.render(pages);
  } catch (error) {
    if (required) result.errors.push(`It could not be rendered: ${error.message}`);
    else result.warnings.push(`No screenshots for the review: ${error.message}`);
    return null;
  }
  const shots = {};
  for (const page of pages) {
    const r = rendered[page.id] || { ok: false, error: "not rendered" };
    if (r.screenshot) shots[page.mode] = r.screenshot;
    if (!required) continue;
    if (!r.ok) { result.errors.push(`In ${page.mode} mode it did not load: ${r.error}`); continue; }
    const errors = (r.errors || []).filter((e) => !/^snapshot failed/u.test(e));
    if (errors.length) result.errors.push(`In ${page.mode} mode its script failed: ${errors.slice(0, 3).join("; ")}.`);
    if (!r.text && !r.canvases && (r.elements || 0) < 1) result.errors.push(`In ${page.mode} mode it drew nothing (no text, no visible element, no canvas).`);
  }
  if (required) result.steps.push(step("renders headless (light and dark)", result.errors.length === 0, pages.map((p) => `${p.mode}: ${rendered[p.id]?.text ?? 0} chars, ${rendered[p.id]?.elements ?? 0} elements`).join("; ")));
  return Object.keys(shots).length ? shots : null;
}

async function checkTheme(folder, creation, deps, result) {
  const { value: theme, error } = await readJson(path.join(folder, "theme.json"));
  result.files = ["theme.json"];
  if (error) { result.errors.push(`${error} A theme's folder holds theme.json (start from ThemeRpc.getTheme of the theme it should resemble).`); return; }
  if (theme.id !== creation.id) result.errors.push(`theme.json id "${theme.id}" differs from creation.json id "${creation.id}".`);
  const validated = await deps.themes.validateTheme(theme);
  result.steps.push(step("tokens validate", validated.ok, validated.contrast ? `contrast ${JSON.stringify(validated.contrast)}` : ""));
  result.errors.push(...validated.errors);
  result.warnings.push(...(validated.warnings || []));
  if (!validated.ok) return;
  // Manifest v2: the wallpapers and sounds it names are in the folder, checked by their contents (themes spec §2.1).
  const assets = await checkThemeAssets(folder, theme);
  if (assets.files.length) result.steps.push(step("theme files check", assets.errors.length === 0, `${assets.files.length} files, ${Math.ceil(assets.total / 1024)} KB`));
  result.errors.push(...assets.errors);
  result.files.push(...assets.files.map((f) => f.rel));
  if (assets.errors.length) return;
  const pages = [];
  for (const mode of ["light", "dark"]) {
    const html = path.join(deps.artifacts, `theme-${mode}.html`);
    await mkdir(deps.artifacts, { recursive: true });
    await writeFile(html, themePreviewHtml(theme.name || creation.name, theme.tokens?.[mode]));
    pages.push({ id: `theme-${mode}`, mode, html, width: 640, height: 300, out: path.join(deps.artifacts, `${mode}.png`), settleMs: 200 });
  }
  result.screenshots = await screenshotsFor(deps, pages, result, { required: false });
}

async function checkExtensionCreation(folder, creation, deps, result) {
  const { value: manifest, error } = await readJson(path.join(folder, "extension.json"));
  if (error) { result.errors.push(`${error} A ${creation.kind}'s folder holds extension.json and one HTML file.`); return; }
  const entry = String(manifest.entry || "index.html");
  const html = /^[\w.-]+\.html?$/u.test(entry) ? await readFile(path.join(folder, entry), "utf8").catch(() => null) : null;
  result.files = ["extension.json", entry];
  const checked = checkExtension(manifest, html);
  if (manifest.kind !== creation.kind) checked.errors.push(`extension.json kind "${manifest.kind}" differs from creation.json kind "${creation.kind}".`);
  if (manifest.id !== creation.id) checked.errors.push(`extension.json id "${manifest.id}" differs from creation.json id "${creation.id}".`);
  result.steps.push(step("manifest and markup", checked.errors.length === 0));
  result.errors.push(...checked.errors);
  result.warnings.push(...checked.warnings);
  if (checked.errors.length) return;
  const lint = await lintFindings(html, entry);
  result.steps.push(step("UI-kit lint", lint.length === 0, lint.length ? `${lint.length} finding(s)` : ""));
  result.errors.push(...lint);
  const size = manifest.size || (creation.kind === "applet" ? { w: 120, h: 32 } : { w: 300, h: 200 });
  const pages = [];
  await mkdir(deps.artifacts, { recursive: true });
  for (const mode of ["light", "dark"]) {
    const tokens = await deps.themeTokens(mode);
    // As the desktop shows it: the sandbox policy first, the theme's colours, the surface below.
    const page = wrapExtensionHtml(html, `${tokensCss(tokens)} html,body{margin:0;background:var(--os-surface-1);color-scheme:${mode}}`);
    const file = path.join(deps.artifacts, `${creation.kind}-${mode}.html`);
    await writeFile(file, page);
    pages.push({ id: `${creation.kind}-${mode}`, mode, html: file, width: size.w, height: size.h, out: path.join(deps.artifacts, `${mode}.png`) });
  }
  result.screenshots = await screenshotsFor(deps, pages, result, { required: true });
}

async function checkExperience(folder, creation, deps, result) {
  const source = await readFile(path.join(folder, "entrypoint.js"), "utf8").catch(() => null);
  result.files = ["entrypoint.js"];
  if (source === null) { result.errors.push("entrypoint.js is missing. Start from the closest example in the experience project's src/entrypoints/ (AGENT.md lists them)."); return; }
  if (!validContentId(creation.kind, creation.id)) result.errors.push("creation.json id: the entry point id, lowercase letters, digits and dashes.");
  if (creation.category !== undefined && !ENTRYPOINT_CATEGORIES.has(creation.category)) result.errors.push(`creation.json category: one of ${[...ENTRYPOINT_CATEGORIES].join(", ")}.`);
  const parseError = parseModule(source, "entrypoint.js");
  if (parseError) result.errors.push(parseError);
  if (!/extends\s+ExperienceSDK\.EntryPoint\b/u.test(source) || !/\bmount\s*\(/u.test(source)) {
    result.errors.push("entrypoint.js must define a class that extends ExperienceSDK.EntryPoint with a mount(ctx) method (see any example entry point).");
  }
  result.steps.push(step("entry point parses", result.errors.length === 0));
  if (result.errors.length) return;
  if (!deps.experience?.liveCheck) { result.errors.push("The experience runtime is not available here, so it could not be seen drawing."); return; }
  const live = await deps.experience.liveCheck(creation, source);
  result.steps.push(step("opens and draws frames", live.ok, live.ok ? `${live.frames} frame(s), ${live.entities ?? "?"} entities` : live.error));
  if (!live.ok) result.errors.push(live.error);
}

async function checkApp(folder, creation, deps, result) {
  const { value: raw, error } = await readJson(path.join(folder, "app.json"));
  if (error) { result.errors.push(`${error} An app's folder holds app.json (app-spec §2).`); return; }
  const checked = checkManifest(raw);
  if (raw.id !== creation.id) checked.errors.push(`app.json id "${raw.id}" differs from creation.json id "${creation.id}".`);
  result.steps.push(step("valid manifest", checked.errors.length === 0));
  result.errors.push(...checked.errors);
  result.files = ["app.json"];
  if (checked.errors.length) return;
  const manifest = checked.manifest;
  // The app's own icon (AppIcons.js): a named file must be there and be a plain picture.
  if (isIconFile(manifest.icon)) {
    try { await readPackageIcon(folder, manifest); } catch (iconError) { result.errors.push(iconError.message); }
  } else if (!/^https:/u.test(String(manifest.icon || ""))) {
    result.warnings.push("icon: add the app's own icon, an icon.svg (or icon.png, at most 64 KiB) in the creation folder, and set \"icon\": \"icon.svg\" in app.json; otherwise the dock, window frame and store show a generic one.");
  }
  if (manifest.kind === "web") {
    // Exempt from the look-and-feel check: it is someone else's page. It must answer.
    const fetcher = deps.fetch || siteFetch(localOrigin(manifest.url)); // the page of the app being made
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    try {
      const response = await fetcher(manifest.url, { method: "GET", redirect: "follow", signal: controller.signal });
      const ok = response.status < 400;
      result.steps.push(step("its page answers", ok, `HTTP ${response.status}`));
      if (!ok) result.errors.push(`${manifest.url} answered HTTP ${response.status}.`);
      // The site's own icon, so the launcher shows it instead of a generic one: name the exact
      // address to put in app.json (a same-host https image; the OS fetches and caches it).
      if (ok && !/^https:/u.test(String(manifest.icon || ""))) {
        const html = typeof response.text === "function" ? await response.text().catch(() => "") : "";
        const icon = siteIcon(html, response.url || manifest.url);
        if (icon) result.warnings.push(`icon: set "icon": "${icon}" in app.json to show the site's own icon (it shows "${manifest.icon || "globe"}" now).`);
      }
    } catch (fetchError) {
      result.steps.push(step("its page answers", false));
      result.errors.push(`${manifest.url} did not answer: ${controller.signal.aborted ? "timed out after 6 s" : fetchError.message}.`);
    } finally {
      clearTimeout(timer);
    }
    return;
  }
  const files = await listFiles(folder);
  result.files = ["app.json", ...files.filter((f) => /\.(js|css|md)$/u.test(f)).slice(0, 8)];
  const module = manifest.launch.component.module;
  const source = await readFile(path.join(folder, module), "utf8").catch(() => null);
  if (source === null) result.errors.push(`launch.component.module ${module} is missing.`);
  else {
    const parseError = parseModule(source, module);
    if (parseError) result.errors.push(parseError);
    if (!new RegExp(`export\\s+(default\\s+)?class\\s+${manifest.launch.component.export}\\b|export\\s*\\{[^}]*\\b${manifest.launch.component.export}\\b`, "u").test(source)) {
      result.errors.push(`${module} does not export ${manifest.launch.component.export}.`);
    }
  }
  // Commands an app declares in app.json (handled by its backend or front end),
  // plus any command({id}) fields on a first-party-style root component.
  const commands = (Array.isArray(manifest.commands) ? manifest.commands : []).map((c) => c?.id).filter(Boolean);
  const lint = [];
  for (const file of files.filter((f) => /\.(js|css)$/u.test(f) && f.split(path.sep)[0] === "src")) {
    const text = await readFile(path.join(folder, file), "utf8").catch(() => "");
    for (const m of text.matchAll(/command\(\s*\{[^}]*?\bid:\s*["'`]([\w.-]+)["'`]/gu)) {
      commands.push(m[1]);
      // App-spec §11.3: every command says what the Assistant needs before running it.
      if (!/\brisk:\s*["'`](read|local-write|outward|destructive)["'`]/u.test(firstObjectLiteral(text, m.index))) {
        result.errors.push(`${file}: command "${m[1]}" has no risk; add risk: "read" | "local-write" | "outward" | "destructive" (outward = it sends, posts, calls or publishes).`);
      }
    }
    if (file.startsWith(`src${path.sep}client`)) lint.push(...(await lintFindings(text, file)));
  }
  result.steps.push(step("commands declared", commands.length > 0, commands.slice(0, 10).join(", ")));
  if (!commands.length) result.errors.push("No commands are declared: an app lists what it can do in app.json \"commands\" (id, title, description, intents, risk, handler \"backend\" or \"frontend\", input schema), so a person and the Assistant can drive it without opening it.");
  if (manifest.backend?.mode === "proxy") {
    const entry = await readFile(path.join(folder, manifest.backend.entry), "utf8").catch(() => null);
    if (entry === null) result.errors.push(`backend.entry ${manifest.backend.entry} is missing.`);
    else {
      const parseError = parseModule(entry, manifest.backend.entry);
      if (parseError) result.errors.push(parseError);
      for (const c of (manifest.commands || []).filter((c) => c?.handler === "backend")) {
        if (!new RegExp(`app\\.command\\(\\s*["'\`]${String(c.id).replace(/\./gu, "\\.")}["'\`]`, "u").test(entry)) result.errors.push(`${manifest.backend.entry} has no app.command("${c.id}", ...) handler for the backend command "${c.id}".`);
      }
    }
  }
  result.steps.push(step("UI-kit lint", lint.length === 0, lint.length ? `${lint.length} finding(s)` : ""));
  result.errors.push(...lint.slice(0, MAX_LINT));
  // The compliance score (AppCompliance.js): everything the built-in apps support, each item
  // with its reason. It is a target, not a gate (coordinator, 2026-12-07): the Assistant works
  // through the failing items before packaging, and publishing stores and shows the score, but a
  // low score never refuses a deploy, package or publish. Only real problems above are errors.
  const compliance = await scoreApp(folder, { lint });
  result.compliance = compliance;
  result.steps.push(step("compliance", true, `${compliance.score}/${compliance.total} (${compliance.percent}%, target ${Math.round(COMPLIANCE_BAR * 100)}%)`));
  if (!compliance.passesBar) result.warnings.push(...compliance.failing.map((f) => `Compliance: ${f}`));
  const runtime = runtimeAvailable(manifest);
  result.steps.push(step("starts", runtime.ok, runtime.ok ? "" : runtime.code));
  if (!runtime.ok) result.errors.push(runtime.error);
}

/**
 * The best icon a page links to (apple-touch-icon, then the largest png icon, then any icon),
 * as an absolute https address on the page's own host; null when there is none.
 */
export function siteIcon(html, pageUrl) {
  let base;
  try { base = new URL(pageUrl); } catch { return null; }
  const links = [];
  for (const tag of String(html).slice(0, 200000).match(/<link\b[^>]*>/giu) || []) {
    const rel = /\brel\s*=\s*["']([^"']+)["']/iu.exec(tag)?.[1]?.toLowerCase() || "";
    const href = /\bhref\s*=\s*["']([^"']+)["']/iu.exec(tag)?.[1];
    if (!href || !/(^|\s)(icon|apple-touch-icon)(\s|$)/u.test(rel)) continue;
    let url;
    try { url = new URL(href, base); } catch { continue; }
    if (url.protocol !== "https:" || url.hostname !== base.hostname) continue;
    const size = Number(/\bsizes\s*=\s*["'](\d+)x\d+/iu.exec(tag)?.[1] || 0);
    const score = (rel.includes("apple-touch-icon") ? 1000 : 0) + size + (/\.png(\?|$)/iu.test(url.pathname) ? 50 : 0) + (/\.svg(\?|$)/iu.test(url.pathname) ? 40 : 0);
    links.push({ url: url.href, score });
  }
  links.sort((a, b) => b.score - a.score);
  return links[0]?.url || null;
}

/**
 * A web app whose app.json names no picture of its own (no icon, or a Bootstrap glyph, which the
 * dock, launcher and window frame show as a generic globe) gets its site's own icon (siteIcon),
 * written into app.json so the installed app and any package carry it. A site's favicon.ico is
 * a browser tab icon (16-32 px, often a plain glyph), so it is replaced by the site's app icon
 * when the site has one. Deploy and package call this before their check (2026-12-09: the
 * Assistant deployed two web apps without acting on the check's warning that named the icon, and
 * on a retake named draw.io's grey 32 px favicon.ico, not its app icon). Only a same-host https
 * icon that the manifest check accepts is written; anything else leaves app.json as it was.
 * Returns the icon written, or null.
 */
export async function fillSiteIcon(folder, { fetch: given = null, timeoutMs = 6000 } = {}) {
  const file = path.join(folder, "app.json");
  const { value: raw } = await readJson(file);
  const tabIcon = /^https:\/\/[^?#]+\.ico([?#]|$)/iu.test(String(raw?.icon || ""));
  if (!raw || raw.kind !== "web" || isIconFile(raw.icon) || (/^https:/u.test(String(raw.icon || "")) && !tabIcon)) return null;
  let url;
  try { url = new URL(String(raw.url)); } catch { return null; }
  if (url.protocol !== "https:") return null;
  try {
    const response = await (given || siteFetch(localOrigin(url.href)))(url.href, { method: "GET", redirect: "follow", signal: AbortSignal.timeout(timeoutMs) });
    if (!response || response.status >= 400 || typeof response.text !== "function") return null;
    const icon = siteIcon(await response.text(), response.url || url.href);
    if (!icon || icon === raw.icon || (tabIcon && /\.ico([?#]|$)/iu.test(icon))) return null;
    const next = { ...raw, icon };
    if (checkManifest(next).errors.length) return null;
    await writeFile(file, `${JSON.stringify(next, null, 2)}\n`);
    return icon;
  } catch {
    return null;
  }
}

export async function folderExists(folder) {
  return Boolean(await stat(folder).then((s) => s.isDirectory(), () => false));
}
