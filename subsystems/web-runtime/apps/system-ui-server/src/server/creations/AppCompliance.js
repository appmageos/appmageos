// The compliance score of an installed (third-party) app ("we'll keep a
// compliance score of apps so that it supports everything, divided by everything we support in
// our apps").
//
// This file is the one definition. CATEGORIES lists what every built-in app gets (OsAppShellBase,
// the UI kit, command/state fields with risk, human-only controls, a11y, i18n, docs, icons,
// remembered state, logging, tests, listing media) and, for each, the items an installed app must
// meet, each with a check that returns true or the reason it fails. Everything else derives from
// this list: the run check (CreationChecks.checkApp) adds `compliance` to its result and lists
// each failing item as a warning, so the Assistant iterates toward the bar before packaging (a low
// score never refuses a deploy, package or publish); the store listing carries
// complianceSummary(); App Center shows that summary. Nobody copies the category list.
//
// Items the platform cannot give an installed app yet are listed with `available: false`: they
// are shown, but neither counted nor required, so the score is honest about both sides.
//
// The checks read source text; they never import or run the app.
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { checkManifest } from "./AppPackages.js";
import { iconProblem, isIconFile } from "./AppIcons.js";

export const COMPLIANCE_VERSION = 1;
/** The target: every available item passes. The Assistant iterates toward it before packaging; it never blocks a publish. */
export const COMPLIANCE_BAR = 1;
export const SHELL_MODULE = "/app-sdk/app-shell";
const RISKS = ["read", "local-write", "outward", "destructive"];
const MAX_FILES = 300;
const MAX_BYTES = 512 * 1024;

// ── what the checks read ──

async function walk(root, rel = "", out = []) {
  for (const entry of await readdir(path.join(root, rel), { withFileTypes: true }).catch(() => [])) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const relPath = path.posix.join(rel, entry.name);
    if (entry.isDirectory()) await walk(root, relPath, out);
    else if (out.length < MAX_FILES) out.push(relPath);
  }
  return out;
}

/** Everything the items look at, read once. `lint` is the run check's UI-kit lint findings. */
export async function readAppContext(folder, { lint = [] } = {}) {
  const list = await walk(folder);
  const text = new Map();
  for (const file of list.filter((f) => /\.(js|mjs|css|json|md|html)$/u.test(f))) {
    const body = await readFile(path.join(folder, file)).catch(() => null);
    if (body && body.length <= MAX_BYTES) text.set(file, body.toString("utf8"));
  }
  let raw = null;
  try { raw = JSON.parse(text.get("app.json") || "null"); } catch { raw = null; }
  const manifest = raw && typeof raw === "object" ? raw : {};
  const rootModule = manifest.launch?.component?.module;
  const client = [...text].filter(([f]) => f.startsWith("src/client/") && /\.(js|mjs|css|html)$/u.test(f));
  const server = [...text].filter(([f]) => f.startsWith("src/server/") && /\.(js|mjs)$/u.test(f));
  const json = (file) => { try { return JSON.parse(text.get(file) || "null"); } catch { return undefined; } };
  let icon = null;
  if (isIconFile(manifest.icon)) icon = await readFile(path.join(folder, manifest.icon)).catch(() => null);
  return {
    folder, files: list, text, raw, manifest, lint,
    root: rootModule ? text.get(rootModule) ?? null : null, rootModule,
    clientText: client.map(([, t]) => t).join("\n"), clientFiles: client,
    serverText: server.map(([, t]) => t).join("\n"),
    commands: Array.isArray(manifest.commands) ? manifest.commands.filter((c) => c && typeof c === "object") : [],
    sourceCommands: sourceCommands(client),
    messages: json("assets/locales/en.json"),
    examples: json("tests/commands.json"),
    icon,
  };
}

// Sample, demo or placeholder rows written into the person's own data on first run.
const SEEDED_ROWS = /\b(?:sample|demo|seed|fake|mock|placeholder|dummy)[_\s-]?(?:items|data|rows|entries|records|list)\b|\bsample\s*:\s*true\b|\bseed(?:s|ed|ing)?\s+(?:with\s+)?(?:sample|demo|example|placeholder)/iu;

/** command({ id, risk, ... }) fields in client source: [{ id, risk, file }]. */
function sourceCommands(client) {
  const out = [];
  for (const [file, body] of client) {
    for (const m of body.matchAll(/\bcommand\(\s*\{/gu)) {
      const literal = objectLiteral(body, m.index + m[0].length - 1);
      const id = /\bid:\s*["'`]([\w.-]+)["'`]/u.exec(literal)?.[1];
      if (id) out.push({ id, risk: /\brisk:\s*["'`]([\w-]+)["'`]/u.exec(literal)?.[1] || null, humanOnly: /\bhumanOnly:\s*true/u.test(literal), file });
    }
  }
  return out;
}

function objectLiteral(text, start) {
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

/** Markup tags written in client source (template literals and html files). */
function tags(ctx, name) {
  return [...ctx.clientText.matchAll(new RegExp(`<${name}\\b[^>]*>`, "giu"))].map((m) => ({ tag: m[0], index: m.index }));
}

/** Translation keys used: t("..."), labelKey/titleKey/...Key: "...", data-*-key="...". */
function usedKeys(ctx) {
  const keys = new Set();
  for (const m of ctx.clientText.matchAll(/\bt\(\s*(["'`])((?:(?!\1)[^\\$]|\\.)+)\1/gu)) keys.add(m[2]);
  for (const m of ctx.clientText.matchAll(/\b\w*Key:\s*(["'`])((?:(?!\1)[^\\$]|\\.)+)\1/gu)) keys.add(m[2]);
  return keys;
}

const backendHandlers = (ctx) => new Set([...ctx.serverText.matchAll(/app\.command\(\s*["'`]([\w.-]+)["'`]/gu)].map((m) => m[1]));
const list = (items, n = 4) => items.slice(0, n).join(", ") + (items.length > n ? ` and ${items.length - n} more` : "");
const pass = true;
/** camelCase, snake_case and dotted keys: what a person should never read in a label. */
const IDENTIFIER = /^(?:[a-z]+(?:[A-Z][a-z0-9]*)+|[a-z0-9]+(?:_[a-z0-9]+)+|[a-z]+(?:\.[a-z]+)+)$/u;

// What a permission is for, by what the code calls; a declared permission nothing uses is a
// needless ask of the person.
const PERMISSION_USES = {
  "settings.read": (ctx) => /OSConfigurationRpc\.getSettings?\b/u.test(ctx.clientText + ctx.serverText), // the OS look needs no permission
  network: (ctx) => /\bfetch\(|app\.fetch\(/u.test(ctx.clientText + ctx.serverText),
  notifications: (ctx) => /notify\(|Notification\b/u.test(ctx.clientText + ctx.serverText),
  "file-picker": (ctx) => /files\.pick\(/u.test(ctx.clientText),
  files: (ctx) => /appmage\.files\.|FileManagerRpc\./u.test(ctx.clientText + ctx.serverText),
  camera: (ctx) => /getUserMedia|camera/u.test(ctx.clientText),
  microphone: (ctx) => /getUserMedia|microphone/u.test(ctx.clientText),
  clipboard: (ctx) => /clipboard/iu.test(ctx.clientText + ctx.serverText),
};

// ── the definition ──

/**
 * [{ id, label, why, items: [{ id, label, available?, check(ctx) -> true | reason }] }].
 * `why` names what a built-in app gets; each reason says what to change.
 */
export const CATEGORIES = Object.freeze([
  { id: "identity", label: "Identity and listing", why: "Built-in apps have a name, icon, description and version everywhere they appear.", items: [
    { id: "manifest", label: "app.json is valid", check: (ctx) => { const { errors } = checkManifest(ctx.raw || {}); return errors.length ? errors[0] : pass; } },
    { id: "description", label: "A one-paragraph description", check: (ctx) => (typeof ctx.manifest.description === "string" && ctx.manifest.description.trim().length >= 20 && ctx.manifest.description.length <= 600) || "app.json description: one paragraph (20-600 characters) of what it does, for the launcher and the store." },
    { id: "version", label: "A version", check: (ctx) => /^\d+\.\d+\.\d+$/u.test(String(ctx.manifest.version || "")) || "app.json version: like 1.0.0." },
    { id: "icon", label: "Its own icon file", check: (ctx) => {
      if (!isIconFile(ctx.manifest.icon)) return "app.json icon: \"icon.svg\" (a file in the project), so the dock, launcher, window and store show it; a glyph name can't be drawn there.";
      if (!ctx.icon) return `icon: ${ctx.manifest.icon} is missing.`;
      return iconProblem(ctx.icon, ctx.manifest.icon.endsWith(".png") ? "image/png" : "image/svg+xml") || pass;
    } },
    { id: "category", label: "A store category", check: (ctx) => /^[a-z][a-z-]{1,39}$/u.test(String(ctx.manifest.category || "")) || "app.json category: one word such as productivity, health, utilities, education, entertainment." },
  ] },
  { id: "shell", label: "Window and app shell", why: "Built-in apps share OsAppShellBase: the app menu, the tab strip or single-view bar and our window controls.", items: [
    { id: "extends-shell", label: "The window is the OS app shell", check: (ctx) => {
      if (!ctx.root) return `launch.component.module ${ctx.rootModule || "(none)"} is missing.`;
      const name = ctx.manifest.launch?.component?.export;
      if (!new RegExp(`from\\s+["'\`]${SHELL_MODULE.replace(/\//gu, "\\/")}["'\`]`, "u").test(ctx.root)) return `${ctx.rootModule}: import { AppShell } from "${SHELL_MODULE}" (the same menu, tabs and window controls as the built-in apps).`;
      return new RegExp(`class\\s+${name}\\s+extends\\s+AppShell\\b`, "u").test(ctx.root) || `${ctx.rootModule}: class ${name} extends AppShell.`;
    } },
    { id: "shell-mode", label: "Single view or tabs, chosen on purpose", check: (ctx) => /static\s+tabs\s*=\s*(true|false)\b/u.test(ctx.root || "") || "Say which shell fits: static tabs = true for documents or places opened side by side, false for one view." },
    { id: "own-controls", label: "No window controls of its own", check: (ctx) => !/AppMageWindow|messageHandlers|window\.close\(/u.test(ctx.clientText) || "The shell draws minimize, maximize and close; don't call AppMageWindow or window.close() yourself (use this.windowControl(\"close\") if you must)." },
    { id: "window-size", label: "A starting window size", check: (ctx) => { const n = ctx.manifest.launch?.window?.modes?.normal; return (Number.isInteger(n?.width) && Number.isInteger(n?.height) && n.width >= 320 && n.height >= 240) || "app.json launch.window.modes.normal: {\"width\": 720, \"height\": 560} (at least 320 x 240)."; } },
  ] },
  { id: "look", label: "Look and feel", why: "Built-in apps follow the theme, accent, fonts and light/dark mode through tokens.", items: [
    { id: "ui-kit-lint", label: "Theme tokens only (UI-kit lint)", check: (ctx) => !ctx.lint.length || `${ctx.lint.length} lint finding(s), first: ${ctx.lint[0]}` },
    { id: "no-own-scheme", label: "Light and dark come from the theme", check: (ctx) => !/prefers-color-scheme/u.test(ctx.clientText) || "Remove prefers-color-scheme rules: the theme tokens already switch with the person's light/dark setting." },
    { id: "interaction-states", label: "Controls show hover and press", check: (ctx) => /this\.button\(|class=["'`][^"'`]*\bapp-button\b/u.test(ctx.clientText) || (/:hover/u.test(ctx.clientText) && /:active/u.test(ctx.clientText)) || "Use this.button(...) / class=\"app-button\" (hover, press and focus are built in), or give your controls :hover and :active styles." },
  ] },
  { id: "design", label: "Designed for its purpose", why: "Built-in apps lead with what they are for, read as words a person uses, guide an empty view and space things on the theme's scale.", items: [
    { id: "hero", label: "A hero and a primary action", check: (ctx) => {
      if (!/class=["'`][^"'`]*\bapp-hero(?![\w-])|this\.progressRing\(/u.test(ctx.clientText)) return "Lead with what the app is for: a hero (class=\"app-hero\"), e.g. this.progressRing({ value, max }) for a goal, the big number or the main input, rather than a form generated from the schema.";
      return /variant:\s*["'`](?:primary|chip)["'`]|data-variant=["'`](?:primary|chip)["'`]|this\.quickActions\(/u.test(ctx.clientText) || "Give the hero its primary action: a primary button (variant: \"primary\") or quick-action chips (this.quickActions([...])) for the common taps.";
    } },
    { id: "empty-state", label: "A helpful empty state", check: (ctx) => /this\.emptyState\(|\bapp-empty-state\b/u.test(ctx.clientText) || "Say what an empty view means and offer the first step: this.emptyState({ iconName, titleKey, messageKey, action }), not a bare \"Nothing here\"." },
    { id: "starts-empty", label: "Starts with the person's own data only", check: (ctx) => {
      // 2026-12-11 (s08): a helper seeded four "sample" subscriptions into the person's tracker, so
      // its first total counted things the person never had. An app's store starts empty; the
      // empty state shows the first step instead.
      const m = (ctx.clientText + ctx.serverText).match(SEEDED_ROWS);
      return !m || `"${m[0]}": don't seed sample, demo or placeholder entries into the person's data; start empty and let this.emptyState(...) offer the first step.`;
    } },
    { id: "no-raw-keys", label: "No raw identifiers in visible text", check: (ctx) => {
      const shown = Object.values(ctx.messages && typeof ctx.messages === "object" ? ctx.messages : {}).filter((v) => typeof v === "string" && IDENTIFIER.test(v.trim()));
      if (shown.length) return `assets/locales/en.json shows ${list(shown.map((v) => `"${v}"`))} as text: write the words a person reads ("Remaining", not "remainingMl").`;
      const untitled = ctx.commands.flatMap((c) => Object.entries(c.input?.properties || {}).filter(([, p]) => typeof p?.title !== "string" || !p.title.trim() || IDENTIFIER.test(p.title.trim())).map(([key]) => `${c.id}.${key}`));
      if (untitled.length) return `Give each input field a "title" in app.json (the label the window and the Assistant show; a "unit" too when it has one): ${list(untitled)}.`;
      const keyed = ctx.clientText.match(/\.map\(\s*\(\s*\[\s*(\w+)\s*,[^\]]*\]\s*\)\s*=>[\s\S]{0,400}?\$\{\s*(?:this\.t\(\s*)?(?:this\.(?:label|humanize)\(\s*)?\1\s*\)*\s*\}/u);
      if (keyed) return "The window shows data keys as labels (Object.entries(...).map(([key ...]) => ...${key}...): give each value its own translated label and unit.";
      return !/replace\(\s*\/\(\[a-z\]\)\(\[A-Z\]\)\//u.test(ctx.clientText) || "A key-to-words helper (\"totalMl\" -> \"Total ml\") still shows identifiers; label each value with this.t(\"...\") instead.";
    } },
    { id: "spacing-tokens", label: "Spacing from the theme's scale", check: (ctx) => {
      for (const m of ctx.clientText.matchAll(/(?<![\w-])(?:margin|padding|gap|row-gap|column-gap)(?:-(?:inline|block)(?:-(?:start|end))?)?\s*:\s*([^;}"'`\n]+)/gu)) {
        const bare = m[1].replace(/var\([^()]*(?:\([^()]*\)[^()]*)*\)/gu, "");
        const length = bare.match(/(?<![\w.-])(?:\d*\.)?\d+(?:px|rem|em)\b/u);
        if (length && !/^0(?:px|rem|em)$/u.test(length[0])) return `"${m[0].trim().slice(0, 60)}": space with the scale, var(--app-space-1|2|3|4|6), so every app lines up.`;
      }
      return pass;
    } },
  ] },
  { id: "layout", label: "Layout", why: "Built-in apps draw inside the shell's workspace and fit phone-sized to full-screen windows.", items: [
    { id: "workspace", label: "Draws in the shell's workspace", check: (ctx) => /\brenderWorkspace\s*\(/u.test(ctx.root || "") || "Override renderWorkspace(tab) and return the view; the shell owns the chrome around it." },
    { id: "fits-small", label: "Fits a phone-sized window", check: (ctx) => {
      const wide = [...ctx.clientText.matchAll(/(?:min-)?(?:width|inline-size)\s*:\s*(\d+)px/gu)].filter((m) => Number(m[1]) > 360);
      return !wide.length || `A fixed width of ${wide[0][1]}px won't fit a phone-sized window; use max-inline-size, %, or the shell's size classes ([data-os-size]).`;
    } },
    { id: "logical", label: "Right-to-left safe (logical properties)", check: (ctx) => {
      const physical = ctx.clientText.match(/\b(?:margin|padding)-(?:left|right)\s*:|(?<![\w-])(?:left|right)\s*:\s*\d|text-align\s*:\s*(?:left|right)\b/u);
      return !physical || `"${physical[0]}": use logical properties (margin-inline-start, inset-inline-end, text-align: start) so right-to-left languages lay out correctly.`;
    } },
  ] },
  { id: "commands", label: "Assistant control", why: "Built-in apps expose command(...) and state(...) fields with a risk, so a person and the Assistant use the same executor.", items: [
    { id: "declared", label: "Commands declared", check: (ctx) => ctx.commands.length > 0 || "app.json commands: what the app can do (id, title, description, intents, risk, handler, input)." },
    { id: "risk", label: "Every command names its risk", check: (ctx) => { const bad = [...ctx.commands, ...ctx.sourceCommands].filter((c) => !RISKS.includes(c.risk)).map((c) => c.id); return !bad.length || `No valid risk on ${list(bad)}: read | local-write | outward | destructive.`; } },
    { id: "intents", label: "Each command has ways to ask for it", check: (ctx) => { const bad = ctx.commands.filter((c) => !Array.isArray(c.intents) || c.intents.length < 2).map((c) => c.id); return !bad.length || `Give ${list(bad)} at least two intents (how a person would ask), so the Assistant finds them.`; } },
    { id: "input-schema", label: "Inputs have schemas", check: (ctx) => {
      const takesInput = new Set([...ctx.serverText.matchAll(/app\.command\(\s*["'`]([\w.-]+)["'`]\s*,\s*(?:async\s*)?\(\s*\{/gu)].map((m) => m[1]));
      const bad = ctx.commands.filter((c) => takesInput.has(c.id) && !c.input).map((c) => c.id);
      return !bad.length || `${list(bad)} take input but declare no "input" JSON schema; the OS checks input against it before your code sees it.`;
    } },
    { id: "handlers", label: "Every command has its handler", check: (ctx) => {
      const backend = backendHandlers(ctx);
      const front = new Set(ctx.sourceCommands.map((c) => c.id));
      const missing = ctx.commands.filter((c) => (c.handler === "frontend" ? !front.has(c.id) : !backend.has(c.id))).map((c) => `${c.id} (${c.handler || "backend"})`);
      return !missing.length || `No handler for ${list(missing)}: app.command("<id>", ...) in the backend, or a command({ id }) field in the window.`;
    } },
    { id: "front-declared", label: "Window commands are declared", check: (ctx) => {
      const declared = new Map(ctx.commands.map((c) => [c.id, c]));
      const bad = ctx.sourceCommands.filter((c) => declared.get(c.id)?.handler !== "frontend" || declared.get(c.id)?.risk !== c.risk).map((c) => c.id);
      return !bad.length || `${list(bad)}: declare each command({...}) field in app.json with handler "frontend" and the same risk.`;
    } },
    { id: "state", label: "The Assistant can read what it shows", check: (ctx) => /\bstate\(\s*\{/u.test(ctx.clientText) || "Add a state({ id, description }, function () { return {...} }) field summarising what the window shows." },
    { id: "human-binding", label: "Buttons run the same commands", check: (ctx) => /commandId:|data-command=/u.test(ctx.clientText) || "Bind controls to commands (this.button({ commandId }) or data-command=\"<id>\"), so a click and the Assistant use one executor." },
    { id: "examples", label: "An example call per command", check: (ctx) => {
      if (ctx.examples === undefined) return "tests/commands.json is not valid JSON.";
      if (!ctx.examples || typeof ctx.examples !== "object") return "tests/commands.json: {\"<command id>\": [{ \"input\": {...} }]} with an example for each command (the store and the Assistant try them).";
      const missing = ctx.commands.filter((c) => !Array.isArray(ctx.examples[c.id]) || !ctx.examples[c.id].length).map((c) => c.id);
      if (missing.length) return `tests/commands.json has no example for ${list(missing)}.`;
      for (const c of ctx.commands) for (const ex of ctx.examples[c.id]) {
        const required = c.input?.required || [];
        const input = ex?.input || {};
        const absent = required.filter((k) => input[k] === undefined);
        if (absent.length) return `tests/commands.json ${c.id}: the example lacks ${absent.join(", ")}.`;
      }
      return pass;
    } },
  ] },
  { id: "safety", label: "Human-only and safety", why: "Built-in apps ask in their own window, confirm hard-to-undo actions and mark the person's own decisions.", items: [
    { id: "no-native-dialogs", label: "No prompt(), confirm() or alert()", check: (ctx) => { const m = ctx.clientText.match(/(?<![\w.])(?:window\.)?(prompt|confirm|alert)\(/u); return !m || `${m[1]}(): use this.ask(...) / this.askText(...) / this.toast(...) (drawn in the app's window, translated, accessible).`; } },
    { id: "destructive-confirm", label: "Hard-to-undo actions ask first", check: (ctx) => {
      const destructive = ctx.commands.filter((c) => c.risk === "destructive").map((c) => c.id);
      if (!destructive.length) return pass;
      const asked = destructive.filter((id) => new RegExp(`(data-command=["'\`]${id}["'\`][^>]*data-confirm-key|commandId:\\s*["'\`]${id}["'\`][^}]*confirmKey)`, "u").test(ctx.clientText) || /this\.ask\(/u.test(ctx.clientText));
      return asked.length === destructive.length || `${list(destructive.filter((id) => !asked.includes(id)))}: confirm before running (confirmKey on the button, or this.ask(...)).`;
    } },
    { id: "human-only", label: "The person's own decisions are human-only", check: (ctx) => {
      const consent = ctx.sourceCommands.filter((c) => /\b(approve|consent|accept|grant|allow)\b/u.test(c.id) && !c.humanOnly).map((c) => c.id);
      return !consent.length || `${list(consent)} record the person's decision: add humanOnly: true so the Assistant can't press them.`;
    } },
  ] },
  { id: "a11y", label: "Accessibility", why: "Built-in apps name every control, keep keyboard order and use real roles.", items: [
    { id: "named-buttons", label: "Every button has a name", check: (ctx) => {
      const bad = [...ctx.clientText.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/giu)].filter((m) => !/aria-label(ledby)?=/u.test(m[1]) && !m[2].replace(/<[^>]*>/gu, "").replace(/\$\{[^}]*icon\([^}]*\)\}/gu, "").trim());
      return !bad.length || `A button with no text and no aria-label: ${bad[0][0].slice(0, 80)}`;
    } },
    { id: "labelled-fields", label: "Every field has a label", check: (ctx) => {
      const bad = ["input", "select", "textarea"].flatMap((name) => tags(ctx, name)).filter(({ tag, index }) => !/type=["'](hidden|submit|button)["']/u.test(tag) && !/aria-label(ledby)?=/u.test(tag)
        && !/<label\b(?:(?!<\/label>)[\s\S])*$/u.test(ctx.clientText.slice(Math.max(0, index - 300), index)));
      return !bad.length || `A field with no label: ${bad[0].tag.slice(0, 80)} (wrap it in <label> or add aria-label).`;
    } },
    { id: "images-alt", label: "Images have alt text", check: (ctx) => { const bad = tags(ctx, "img").filter(({ tag }) => !/\balt=/u.test(tag)); return !bad.length || `An image with no alt: ${bad[0].tag.slice(0, 80)}`; } },
    { id: "tab-order", label: "Natural keyboard order", check: (ctx) => !/tabindex=["']?[1-9]|tabIndex\s*=\s*[1-9]/u.test(ctx.clientText) || "Remove positive tabindex values; keep the document order." },
    { id: "heading", label: "The view has a heading", check: (ctx) => /<h[1-3]\b/u.test(ctx.clientText) || "Give the view a heading (<h1 class=\"app-heading\">), so screen readers can find their way." },
  ] },
  { id: "i18n", label: "Language", why: "Built-in apps translate every string and format dates and numbers in the person's locale.", items: [
    { id: "catalog", label: "A message catalog", check: (ctx) => (ctx.messages && typeof ctx.messages === "object" && !Array.isArray(ctx.messages)) || "assets/locales/en.json: {\"English text\": \"English text\", ...}; add <language>.json files for translations." },
    { id: "translated", label: "Strings go through t()", check: (ctx) => {
      if (!ctx.messages || typeof ctx.messages !== "object") return "No catalog to check against (assets/locales/en.json).";
      const used = [...usedKeys(ctx)];
      if (!used.length) return "No translated strings: write labels with this.t(\"...\") / labelKey so they can be translated.";
      const missing = used.filter((k) => !Object.hasOwn(ctx.messages, k));
      return !missing.length || `assets/locales/en.json lacks ${list(missing.map((k) => `"${k}"`))}.`;
    } },
    { id: "locale-format", label: "Dates and numbers in the person's locale", check: (ctx) => !/\.toLocale(?:Date|Time)?String\(/u.test(ctx.clientText) || "Use this.formatDate/formatTime/formatNumber (the OS language), not toLocale*String()." },
  ] },
  { id: "state", label: "Remembered state and lifecycle", why: "Built-in apps reopen where the person left them and save before closing.", items: [
    { id: "remembers", label: "Remembers where the person was", check: (ctx) => /this\.(remember|recall)\(|static\s+tabs\s*=\s*true/u.test(ctx.clientText) || "Keep the view between launches with this.remember(key, value) / this.recall(key) (tabbed shells remember their tabs)." },
    { id: "before-close", label: "Saves before closing", check: (ctx) => /\bbeforeClose\s*\(/u.test(ctx.root || "") || "Override beforeClose() to save unsaved work (it runs on close and when the OS suspends the window)." },
    { id: "offline", label: "Works offline or says so", check: (ctx) => !(ctx.manifest.permissions || []).some((p) => String(p).startsWith("network")) || /onNetworkChange\s*\(|this\.online\b/u.test(ctx.clientText) || "It uses the network: handle onNetworkChange(online) / this.online (the shell shows an offline banner; keep what works offline working)." },
  ] },
  { id: "privacy", label: "Permissions and privacy", why: "Built-in apps ask only for what they use and run no remote code.", items: [
    { id: "used-permissions", label: "Only permissions it uses", check: (ctx) => {
      const unused = (ctx.manifest.permissions || []).filter((p) => { const tag = String(p).split(":")[0]; const use = PERMISSION_USES[tag] || PERMISSION_USES[tag.split(".")[0]]; return use && !use(ctx); });
      return !unused.length || `Declared but not used: ${list(unused)}; remove them (each is something the person is asked to allow).`;
    } },
    { id: "no-remote-code", label: "No remote or generated code", check: (ctx) => { const m = ctx.clientText.match(/\beval\(|new Function\(|import\(\s*["'`]https?:|src=["']https?:/u); return !m || `"${m[0]}": everything runs from the package; no remote scripts, eval or new Function.`; } },
    { id: "safe-html", label: "Text is escaped", check: (ctx) => { const m = ctx.clientText.match(/\.innerHTML\s*=\s*`[^`]*\$\{/u); return !m || "innerHTML with ${...}: render with this.html`...` (escapes values) or textContent."; } },
  ] },
  { id: "docs", label: "Docs", why: "Built-in apps carry docs/ for people and the Assistant.", items: [
    { id: "index", label: "docs/index.md", check: (ctx) => { const doc = ctx.text.get("docs/index.md"); return (doc && /^---\n[\s\S]*?\btitle:[\s\S]*?\bdescription:[\s\S]*?\n---/u.test(doc)) || "docs/index.md with front matter (title, description): what the app is for and how to use it."; } },
    { id: "usage", label: "A usage guide linked from the index", check: (ctx) => (ctx.text.has("docs/usage.md") && /\]\(\.?\/?usage\.md\)/u.test(ctx.text.get("docs/index.md") || "")) || "docs/usage.md (how to do each thing) linked from docs/index.md." },
    { id: "links", label: "Doc links open", check: (ctx) => {
      for (const [file, body] of ctx.text) {
        if (!file.startsWith("docs/")) continue;
        for (const m of body.matchAll(/\]\((?!https?:|#|mailto:)([^)#\s]+)/gu)) {
          const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), m[1]));
          if (!ctx.files.includes(target)) return `${file} links to ${m[1]}, which is not in the project.`;
        }
      }
      return pass;
    } },
  ] },
  { id: "logging", label: "Logging", why: "Built-in apps log through the structured logger, never console.", items: [
    { id: "no-console", label: "No console.*", check: (ctx) => { const m = (ctx.clientText + ctx.serverText).match(/\bconsole\.\w+/u); return !m || `${m[0]}: use this.log.info/warn/error in the window (the Assistant can read recent problems) and app.log in the backend.`; } },
  ] },
  { id: "media", label: "Store listing", why: "Built-in apps are shown with real screenshots.", items: [
    { id: "scenes", label: "Screenshot scenes", check: (ctx) => {
      const scenes = ctx.manifest.screenshots;
      if (!Array.isArray(scenes) || !scenes.length || scenes.some((s) => typeof s?.scene !== "string" || typeof s?.title !== "string")) return "app.json screenshots: [{\"scene\": \"main\", \"title\": \"...\"}], the views the store shows.";
      return /\bshowScene\s*\(/u.test(ctx.root || "") || "Override showScene(id) to show each scene (the screenshot tool opens ?scene=<id>).";
    } },
  ] },
  { id: "integration", label: "Search and sharing", why: "Built-in apps join OmniSearch, Open With and the share sheet.", items: [
    { id: "omnisearch", label: "Its things in OmniSearch", available: false, check: () => "Installed apps can't add an OmniSearch provider yet." },
    { id: "open-with", label: "Opens files (Open With)", available: false, check: () => "Installed apps can't register file types yet." },
    { id: "share", label: "Share target", available: false, check: () => "Installed apps can't be a share target yet." },
  ] },
]);

/**
 * Score an app folder. Returns { version, score, total, percent, passesBar, categories: [{ id,
 * label, passed, total, items: [{ id, label, ok, reason?, available? }] }], failing: [text] }.
 */
export async function scoreApp(folder, options = {}) {
  return scoreContext(await readAppContext(folder, options));
}

export function scoreContext(ctx) {
  let score = 0, total = 0;
  const failing = [];
  const categories = CATEGORIES.map((category) => {
    let passed = 0, counted = 0;
    const items = category.items.map((item) => {
      const available = item.available !== false;
      let verdict;
      try { verdict = item.check(ctx); } catch (error) { verdict = `The check failed: ${error.message}`; }
      const ok = available && verdict === true;
      if (available) { counted += 1; if (ok) passed += 1; else failing.push(`${category.label} › ${item.label}: ${verdict}`); }
      return { id: item.id, label: item.label, ok, ...(ok ? {} : { reason: String(verdict) }), ...(available ? {} : { available: false }) };
    });
    score += passed; total += counted;
    return { id: category.id, label: category.label, why: category.why, passed, total: counted, items };
  });
  const percent = total ? Math.round((score / total) * 100) : 0;
  return { version: COMPLIANCE_VERSION, score, total, percent, passesBar: total > 0 && score / total >= COMPLIANCE_BAR, categories, failing };
}

/** What a store listing carries and App Center shows: the totals and each category's count. */
export function complianceSummary(result) {
  if (!result) return null;
  return { version: result.version, score: result.score, total: result.total, percent: result.percent,
    categories: result.categories.map((c) => ({ id: c.id, label: c.label, passed: c.passed, total: c.total,
      ...(c.items.some((i) => i.available === false) ? { pending: c.items.filter((i) => i.available === false).map((i) => i.label) } : {}) })) };
}
