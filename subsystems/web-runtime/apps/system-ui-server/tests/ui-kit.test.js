// The shared UI kit: one look for each kind of element in every first-party app and shell surface
// (2026-12-06: Settings, Files and Resources had three different sidebars: Outfit 14px/600 in
// 41px rows, Noto Sans 13px/400 in 36px rows, Noto Sans 18px in 40px rows).
// Static checks: the kit resolves to tokens only, apps use it, and no app restyles it.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join, relative } from "node:path";

const APPS = new URL("../../", import.meta.url).pathname;
const ASSETS = join(APPS, "system-ui-server/src/client/assets");
const read = (path) => readFile(path, "utf8");

const KIT_SELECTOR = /^\.os-(sidebar|list-row|toolbar|tabs?|button|field|card|page-|section-title|ui-root)/u;
// What a theme or Settings must be able to change: these may only be tokens (or neutral keywords).
const TOKEN_ONLY = ["font-family", "font-size", "font-weight", "min-block-size", "border-radius", "color", "background", "letter-spacing", "text-transform"];
const NEUTRAL = /^(inherit|transparent|currentColor|none|0|initial|unset)$/u;

/** Rules inside `@layer base { ... }` of a stylesheet: [{selector, decls: [[prop, value]]}]. */
function layerRules(css, layer) {
  const start = css.indexOf(`@layer ${layer} {`);
  if (start < 0) return [];
  let depth = 0, i = css.indexOf("{", start), end = i;
  for (; end < css.length; end += 1) {
    if (css[end] === "{") depth += 1;
    if (css[end] === "}" && --depth === 0) break;
  }
  const body = css.slice(i + 1, end).replace(/\/\*[\s\S]*?\*\//gu, "");
  const rules = [];
  for (const m of body.matchAll(/([^{}]+)\{([^{}]*)\}/gu)) {
    const selector = m[1].replace(/@media[^{]*$/u, "").trim();
    const decls = m[2].split(";").map((d) => d.split(/:(.*)/su).map((x) => x?.trim())).filter(([p, v]) => p && v);
    rules.push({ selector, decls });
  }
  return rules;
}

/** First-party client sources: each app's src/client and assets, without bundles or vendored code. */
async function sources() {
  const out = [];
  const walk = async (dir) => {
    let entries = [];
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (/^(node_modules|tests|dist|vendors?|lib|third[-_]party|generated|fonts|wasm)$/u.test(entry.name)) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (/\.(js|css)$/u.test(entry.name) && !/\.min\.|\.transpiled\.|bundle|umd/u.test(entry.name)) out.push(path);
    }
  };
  for (const app of await readdir(APPS, { withFileTypes: true })) {
    if (!app.isDirectory()) continue;
    await walk(join(APPS, app.name, "src/client"));
    await walk(join(APPS, app.name, "assets"));
  }
  const sized = await Promise.all(out.map(async (path) => [path, await read(path)]));
  return sized.filter(([, text]) => text.length < 400_000);
}

test("the kit is in @layer base, after the declared layer order, and every themable value is a token", async () => {
  const css = await read(join(ASSETS, "framework-base.css"));
  const order = css.indexOf("@layer reset, bootstrap, tokens, base");
  assert.ok(order >= 0 && order < css.indexOf("@layer base {"), "the layer order is fixed before the first @layer block (this file loads before themes.css)");
  const rules = layerRules(css, "base").filter((r) => r.selector.split(",").some((s) => KIT_SELECTOR.test(s.trim())));
  const selectors = rules.map((r) => r.selector).join(" ");
  for (const piece of [".os-sidebar ", ".os-sidebar-heading", ".os-sidebar-item", ".os-list-row", ".os-toolbar", ".os-tabs", ".os-tab ", ".os-button", ".os-field", ".os-card", ".os-page-title", ".os-page-header"]) {
    assert.ok(selectors.includes(piece.trim()), `the kit defines ${piece.trim()}`);
  }
  const literal = [];
  for (const { selector, decls } of rules) {
    for (const [prop, value] of decls) {
      if (!TOKEN_ONLY.includes(prop)) continue;
      if (NEUTRAL.test(value) || /^var\(--os-/u.test(value) || /^color-mix\(.*var\(--os-/u.test(value) || /^calc\(var\(--os-/u.test(value)) continue;
      literal.push(`${selector} { ${prop}: ${value} }`);
    }
  }
  assert.deepEqual(literal, [], "kit values a theme or Settings must reach are tokens");
});

test("every token the kit uses has a default in the token layer", async () => {
  const kit = await read(join(ASSETS, "framework-base.css"));
  const themes = await read(join(ASSETS, "themes.css"));
  const defined = new Set([...themes.matchAll(/(--os-[a-z0-9-]+)\s*:/gu)].map((m) => m[1]));
  const used = new Set([...kit.slice(kit.indexOf("@layer base {")).matchAll(/var\((--os-[a-z0-9-]+)/gu)].map((m) => m[1]));
  // Set at runtime by AppearanceTokens (the user's font and size), or by a theme with a fallback given at use.
  const runtime = new Set(["--os-font-family", "--os-accent", "--os-text-transform-heading", "--os-border-width", "--os-border-color", "--os-text-primary", "--os-text-secondary", "--os-text-muted", "--os-surface-0", "--os-surface-1", "--os-surface-2", "--os-accent-strong", "--os-on-accent", "--os-on-color", "--os-danger", "--os-focus-border", "--os-font-display", "--os-font-heading-weight"]);
  const missing = [...used].filter((name) => !defined.has(name) && !runtime.has(name));
  assert.deepEqual(missing, []);
  for (const name of ["--os-font-ui", "--os-space-1", "--os-space-4", "--os-sidebar-item-size", "--os-sidebar-item-height", "--os-sidebar-heading-size", "--os-list-row-height", "--os-page-title-font"]) assert.ok(defined.has(name), name);
  assert.match(themes, /--os-sidebar-item-height:\s*calc\(var\(--os-text-sm\)/u, "rows grow with the font-size setting");
  assert.match(themes, /--os-font-ui:\s*var\(--os-font-family/u, "controls follow the UI font setting");
});

// Apps whose sidebar is the kit. A new sidebar joins this list (or uses .os-sidebar-item and passes the scan below).
const SIDEBARS = {
  "files/src/client/components/FileSidebar.js": ["os-sidebar ", "os-sidebar-item ", "os-sidebar-heading "],
  "settings/src/client/components/OsSettingsShell.js": ["os-sidebar\"", "os-sidebar-item ", "os-sidebar-heading\""],
  "task-manager/src/client/components/OsTaskManagerApp.js": ["os-sidebar\"", "os-sidebar-item", "os-sidebar-heading\""],
  "media/src/client/components/shell/MediaSidebar.js": ["os-sidebar ", "os-sidebar-item ", "os-sidebar-heading "],
  "machines/src/client/components/MachinesSidebar.js": ["os-sidebar-section ", "os-sidebar-item "],
  "contacts/src/client/components/ContactsSidebar.js": ["os-sidebar ", "os-sidebar-item ", "os-sidebar-heading\""],
  "chat/src/client/components/ChatSidebar.js": ["os-sidebar-section ", "os-sidebar-item ", "os-sidebar-heading "],
  "mail/src/client/components/MailSidebar.js": ["os-sidebar ", "os-sidebar-item ", "os-sidebar-heading "],
  "system-ui-server/src/client/components/file-manager/FileSelectorDialog.js": ["os-sidebar ", "os-sidebar-item ", "os-sidebar-heading "],
};

test("first-party sidebars use the kit classes", async () => {
  for (const [file, classes] of Object.entries(SIDEBARS)) {
    const source = await read(join(APPS, file));
    for (const cls of classes) assert.ok(source.includes(cls), `${file} uses ${cls.trim()}`);
  }
});

// App rules are not layered, so they beat the kit: an app rule for a sidebar/nav item or heading must
// not set its own font, size or weight. Allowed: rules that only use the kit's own tokens.
const OWN_TYPE = /(?:^|[;{\s])(font-family|font-size|font-weight)\s*:\s*([^;}]+)/gu;
const NAV_SELECTOR = /\.(?:[a-z0-9]+-)*(?:sidebar|nav)-(?:item|btn|title|heading|header|label|section-title)(?![-\w])/u;
// Not navigation: collapsed rails, toggles and action buttons inside a sidebar, and the shell's own tab strip.
const NAV_ALLOW = /sidebar-toggle|eject|menu-btn|collapse|filter-btn|nav-btn\b(?!.*sidebar)|-brand|search|mini-nav|oas-|sidebar-header|header-btn|section-header/u;

test("no app restyles a sidebar item or heading's font, size or weight (the kit tokens do)", async () => {
  const offenders = [];
  for (const [path, text] of await sources()) {
    if (path.endsWith("framework-base.css") || path.endsWith("themes.css")) continue;
    for (const m of text.matchAll(/([^{}`;]+)\{([^{}]*)\}/gu)) {
      const selector = m[1].trim().split("\n").pop().trim();
      if (!NAV_SELECTOR.test(selector) || NAV_ALLOW.test(selector) || /:hover|:active|\[data-active|\.active\b/u.test(selector) && !/font/u.test(m[2])) continue;
      for (const [, prop, value] of m[2].matchAll(OWN_TYPE)) {
        if (/var\(--os-sidebar-/u.test(value) || /^inherit$/u.test(value.trim())) continue;
        offenders.push(`${relative(APPS, path)}: ${selector} { ${prop}: ${value.trim()} }`);
      }
    }
  }
  assert.deepEqual(offenders, []);
});

test("controls use the UI font: only full-screen display surfaces put the display font on their root", async () => {
  const allowed = new Set([
    "desktop-shell/src/client/components/lock/OsLockScreen.js",   // the lock screen clock
    "desktop-shell/src/client/components/login/OsLoginShell.js",  // the greeter clock and name
    "desktop-shell/src/client/components/avatar/AgentAvatarLayer.js", // the avatar's speech bubble
    "installer/src/client/components/OsInstallerApp.js",          // the first-run wizard's page headings (the approved look)
  ]);
  const found = [];
  for (const [path, text] of await sources()) {
    if (/font-family:\s*var\(--os-font-display/u.test(text) && !allowed.has(relative(APPS, path))) found.push(relative(APPS, path));
  }
  assert.deepEqual(found, [], "use --os-font-ui (or .os-page-title for a title)");
  const shell = await read(join(APPS, "system-ui-server/src/client/components/app-shell/OsAppShellBase.js"));
  assert.match(shell, /\.oas-root \{[^}]*font-family: var\(--os-font-ui/u, "every app's root");
});

// 2026-12-06: an unlayered "* { padding: 0 }" in styles.css beat every rule in @layer base, so the
// kit's sidebar padding never applied (items sat flush against the window edge). Shared stylesheets
// keep universal resets inside @layer reset.
test("shared stylesheets: no unlayered universal margin/padding reset", async () => {
  for (const file of ["styles.css", "framework-base.css", "framework-layout.css", "themes.css", "theme-ux.css"]) {
    const css = (await read(join(ASSETS, file)).catch(() => "")).replace(/\/\*[\s\S]*?\*\//gu, "");
    let layered = 0;
    const stack = [];
    for (const m of css.matchAll(/([^{}]*)\{|\}/gu)) {
      if (m[0] === "}") { const top = stack.pop(); if (top) layered -= 1; continue; }
      const sel = m[1].trim();
      const isLayer = sel.startsWith("@layer");
      stack.push(isLayer); if (isLayer) layered += 1;
      if (sel === "*" && !layered) {
        const body = css.slice(m.index + m[0].length, css.indexOf("}", m.index));
        assert.ok(!/\b(padding|margin)\s*:\s*0/u.test(body), `${file}: universal reset outside @layer`);
      }
    }
  }
});
