// Theme capabilities (design: theme-capabilities.md): every look is a general capability a theme
// picks in its own JSON; code and CSS never name a theme.
import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { resolveThemeUx, themeUxDom, windowAnimations, switcherOptions, DEFAULT_UX, DEFAULT_THEME_ID, PANEL_SKIN_KEYS, LAUNCHER_SKIN_KEYS, WINDOW_SKIN_KEYS } from "../src/client/core/ThemeUx.js";
import { allThemeManifests } from "./helpers/theme-manifests.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const themes = Object.fromEntries(allThemeManifests().map(({ theme }) => [theme.id, theme]));
const byLook = (look) => Object.values(themes).find((t) => t.flagship && t.looksLike?.includes(look));
const css = await readFile(path.join(ROOT, "src/client/assets/theme-ux.css"), "utf8");

test("every bundled theme is preinstalled, named and described, and its ux values are all understood", () => {
  for (const t of Object.values(themes)) {
    assert.ok(!t.marketplaceOnly, `${t.id} is preinstalled`);
    assert.ok(t.name && t.description, `${t.id} has a name and a description`);
    assert.doesNotMatch(t.name, /mac\s?os|windows|apple|microsoft|ubuntu/iu, `${t.id}: no trademark in the name`);
    const ux = resolveThemeUx(t);
    // Nothing the theme asked for was dropped as unknown.
    for (const [part, values] of Object.entries(t.ux || {})) {
      if (!values || typeof values !== "object" || ["panel", "widget", "window", "motion"].includes(part)) continue;
      for (const [key, value] of Object.entries(values)) {
        if (key === "buttons" && part === "titlebar") assert.deepEqual(ux.titlebar.buttons, value, `${t.id} titlebar.buttons`);
        else if (ux[part] && key in ux[part]) assert.deepEqual(ux[part][key], value, `${t.id} ${part}.${key}`);
      }
    }
  }
  assert.equal(Object.values(themes).filter((t) => t.default).map((t) => t.id).join(), DEFAULT_THEME_ID, "one default, the fallback one");
  for (const look of ["mac", "windows", "ubuntu", "appmage"]) assert.ok(byLook(look), `a flagship theme looks like ${look}`);
});

test("title bar: side, button set and order, shape, colours, glyphs, title and height come from the theme", () => {
  const mac = themeUxDom(byLook("mac")).dataset;
  assert.deepEqual([mac.titlebarSide, mac.tbButtons, mac.tbShape, mac.tbColors, mac.tbGlyphs, mac.tbTitle],
    ["left", "close minimize maximize", "circle", "semantic", "hover", "center"]);
  const win = themeUxDom(byLook("windows"));
  assert.deepEqual([win.dataset.titlebarSide, win.dataset.tbShape, win.dataset.tbCloseHover, win.dataset.tbTitle], ["right", "square", "danger", "start"]);
  assert.equal(win.properties["--os-ux-order-close"], "3");
  const ubuntu = themeUxDom(byLook("ubuntu"));
  assert.deepEqual([ubuntu.dataset.tbShape, ubuntu.dataset.tbColors, ubuntu.properties["--os-ux-tb-button-size"]], ["circle", "neutral", "24px"]);
  // No ux: today's look, and nothing in theme-ux.css selects it.
  const plain = themeUxDom({}).dataset;
  assert.deepEqual([plain.tbShape, plain.tbTitle, plain.tbHeight, plain.titlebarSide], ["plain", "none", "false", "right"]);
  // A button set without close, or unknown values, falls back instead of breaking the window.
  assert.deepEqual(resolveThemeUx({ ux: { titlebar: { buttons: ["minimize"], shape: "hexagon" } } }).titlebar.buttons, DEFAULT_UX.titlebar.buttons);
  assert.equal(resolveThemeUx({ ux: { titlebar: { shape: "hexagon" } } }).titlebar.shape, "plain");
  // A two-button set hides the third.
  assert.equal(themeUxDom({ ux: { titlebar: { buttons: ["minimize", "close"] } } }).dataset.tbButtons, "minimize close");
  assert.match(css, /:not\(\[data-tb-buttons~="maximize"\]\) \.otc-button\[data-action="toggle-maximize"\]/u);
});

test("dock and taskbar, launcher and in-window material come from the theme", () => {
  const mac = themeUxDom(byLook("mac"), { mode: "light" });
  assert.deepEqual([mac.dataset.dockMagnify, mac.dataset.dockBounce, mac.dataset.dockIndicator, mac.dataset.launcher, mac.dataset.launcherCategories],
    // macOS ships with magnification off; bounce stays.
    ["false", "true", "dot", "paged-grid", "false"]);
  assert.ok(mac.properties["--os-ux-window-menu-backdrop"], "Mac-like menus are translucent");
  // Reduced motion: no magnification, no bounce.
  assert.deepEqual([themeUxDom(byLook("mac"), { reducedMotion: true }).dataset.dockMagnify, themeUxDom(byLook("mac"), { reducedMotion: true }).dataset.dockBounce], ["false", "false"]);
  const win = themeUxDom(byLook("windows"), { mode: "dark" });
  assert.deepEqual([win.dataset.dockAppsButton, win.dataset.dockAlign, win.dataset.dockIndicator, win.dataset.launcher, win.dataset.launcherAlign, win.dataset.launcherPinned, win.dataset.launcherRecent],
    // Start is the taskbar's own launcher button, before Task View and the apps.
    ["none", "center", "bar", "menu", "center", "true", "true"]);
  assert.equal(win.properties["--os-ux-window-chrome-bg"], "#202020");
  const ubuntu = themeUxDom(byLook("ubuntu")).dataset;
  assert.deepEqual([ubuntu.dockFullHeight, ubuntu.dockAppsButton, ubuntu.dockIndicator, ubuntu.launcher], ["true", "none", "dots", "fullscreen-grid"]);
  // Defaults select none of these.
  const plain = themeUxDom({}).dataset;
  assert.deepEqual([plain.dockAppsButton, plain.dockFullHeight, plain.launcher, plain.uxWindow, plain.uxLauncher], ["none", "false", "grid", "", ""]);
});

test("every capability value a theme can pick has its rule in theme-ux.css", () => {
  const values = {
    "tb-shape": ["circle", "square"], "tb-colors": ["semantic"], "tb-glyphs": ["hover"], "tb-close-hover": ["danger", "none"],
    "tb-title": ["start", "center"], "titlebar-side": ["left"],
    "dock-magnify": ["true"], "dock-bounce": ["true"], "dock-indicator": ["none", "dot", "bar"], "dock-align": ["center", "start"],
    "dock-apps-button": ["start", "end"], "dock-full-height": ["true"],
    "launcher": ["paged-grid", "menu", "fullscreen-grid"], "launcher-categories": ["false"],
    "panel-buttons": ["compact"], "panel-vertical-align": ["start"], "shell-blur": ["false"],
    "qs-order": ["toggles-first"], "qs-session-row": ["bottom"], "qs-tiles": ["pill", "square", "module"], "qs-sliders": ["cards"],
    "nc-calendar": ["below", "above"],
  };
  for (const [part, keys] of Object.entries({ panel: PANEL_SKIN_KEYS, launcher: LAUNCHER_SKIN_KEYS, window: WINDOW_SKIN_KEYS })) {
    for (const key of keys) assert.ok(css.includes(`[data-ux-${part}~="${key}"]`), `theme-ux.css draws the ${part} skin's ${key}`);
  }
  for (const [attr, list] of Object.entries(values)) {
    for (const v of list) assert.ok(css.includes(`[data-${attr}="${v}"]`), `theme-ux.css draws data-${attr}="${v}"`);
  }
});

test("quick settings and the notification centre take their layout from the theme", () => {
  const mac = themeUxDom(byLook("mac")).dataset;
  assert.deepEqual([mac.qsOrder, mac.qsSessionRow, mac.qsTiles, mac.qsSliders, mac.ncCalendar, mac.ncGroup],
    ["toggles-first", "bottom", "module", "cards", "below", "app"]);
  const win = themeUxDom(byLook("windows"));
  assert.deepEqual([win.dataset.qsOrder, win.dataset.qsSessionRow, win.dataset.qsTiles, win.dataset.ncCalendar, win.dataset.ncGroup],
    ["toggles-first", "bottom", "square", "below", "app"]);
  assert.equal(win.properties["--os-ux-qs-columns"], "3");
  const ubuntu = themeUxDom(byLook("ubuntu")).dataset;
  assert.deepEqual([ubuntu.qsOrder, ubuntu.qsSessionRow, ubuntu.qsTiles, ubuntu.ncCalendar, ubuntu.ncGroup], ["sliders-first", "top", "pill", "side", "none"]);
  // The three styles each look different; no ux keeps today's panel.
  assert.equal(new Set([mac.qsTiles, win.dataset.qsTiles, ubuntu.qsTiles]).size, 3);
  const plain = themeUxDom({});
  assert.deepEqual([plain.dataset.qsOrder, plain.dataset.qsSessionRow, plain.dataset.qsTiles, plain.dataset.qsSliders, plain.dataset.ncCalendar, plain.dataset.ncGroup, plain.properties["--os-ux-qs-columns"]],
    ["sliders-first", "top", "card", "block", "side", "none", "2"]);
  // Unknown values and out-of-range columns fall back instead of breaking the panel.
  const odd = resolveThemeUx({ ux: { quickSettings: { tiles: "hexagon", columns: 9, order: "random" }, notifications: { calendar: "nowhere", group: "x" } } });
  assert.deepEqual([odd.quickSettings.tiles, odd.quickSettings.columns, odd.quickSettings.order, odd.notifications.calendar, odd.notifications.group],
    ["card", 4, "sliders-first", "side", "none"]);
  // The column count reaches the toggle grid.
  assert.match(css, /\.os-quick-grid \{ grid-template-columns: repeat\(var\(--os-ux-qs-columns/u);
});

test("Orion, the default, takes the best of every platform; the others stay platform-faithful", async () => {
  const orion = themes[DEFAULT_THEME_ID];
  const ux = resolveThemeUx(orion);
  assert.equal(ux.notifications.group, "app", "notifications grouped by app (Mac/Windows)");
  assert.equal(ux.notifications.calendar, "side", "calendar and notifications side by side (GNOME)");
  assert.deepEqual([ux.launcher.pinned, ux.launcher.recent, ux.launcher.categories], [true, true, true], "pinned and recent apps (Windows Start) and categories");
  assert.equal(ux.dock.bounce, true, "launch feedback (Mac)");
  assert.equal(ux.switcher.style, "flat", "Alt+Tab with window previews (Windows/GNOME)");
  assert.equal(ux.quickSettings.tiles, "card", "toggles that fill with the accent when on");
  // Documented: theme-capabilities.md says which capability Orion takes from which platform.
  const doc = await readFile(path.resolve(ROOT, "../../../../project/docs/architecture/design/ui/theme-capabilities.md"), "utf8");
  assert.match(doc, /## What Orion takes from each platform/u);
});

test("skins are mode-aware and refuse values that could break out of a declaration", () => {
  const theme = { ux: { panel: { bg: { light: "#f3f3f3", dark: "#202020" }, shadow: "none; } body { display: none" } } };
  assert.equal(themeUxDom(theme, { mode: "light" }).properties["--os-ux-panel-bg"], "#f3f3f3");
  assert.equal(themeUxDom(theme, { mode: "dark" }).properties["--os-ux-panel-bg"], "#202020");
  assert.equal(themeUxDom(theme).properties["--os-ux-panel-shadow"], undefined);
  assert.equal(themeUxDom(theme).dataset.uxPanel, "bg");
});

test("window animations: the theme's, unless the person chose their own; reduced motion turns them off", () => {
  const mac = byLook("mac");
  assert.deepEqual(windowAnimations(mac, {}), { ...resolveThemeUx(mac).motion.window });
  assert.equal(windowAnimations(mac, { open: "fade" }).open, "fade");
  assert.deepEqual(Object.values(windowAnimations(mac, {}, { reducedMotion: true })).slice(0, 3), ["none", "none", "none"]);
  // No theme motion: the compositor defaults as before.
  assert.deepEqual(windowAnimations({}, {}), { open: "zap", close: "spin", minimize: "squeezimize", duration: 300 });
});

// The rule: no code names a theme. Theme ids may appear only in the theme data, the one default
// fallback (ThemeUx.js DEFAULT_THEME_ID), migration code, tests and translations.
test("no code or stylesheet names a specific theme", { timeout: 120000 }, async () => {
  const APPS = path.resolve(ROOT, "..");
  const SHELL = path.resolve(APPS, "../shell/src");
  const ids = Object.keys(themes);
  const allowed = new Set([path.join(ROOT, "src/client/core/ThemeUx.js")]);
  const skipDir = new Set(["node_modules", "vendor", "vendors", "tests", "test", "smoke-tests", "dist", "build", "i18n", "themes", "docs", "target"]);
  const hits = [];
  async function walk(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { if (!skipDir.has(entry.name) && !entry.name.startsWith(".")) await walk(full); continue; }
      if (!/\.(js|mjs|css|html|rs)$/u.test(entry.name) || /\.(min|transpiled|generated)\./u.test(entry.name) || allowed.has(full)) continue;
      const text = await readFile(full, "utf8");
      if (text.length > 1_500_000) continue; // bundled third-party builds
      text.split("\n").forEach((line, i) => {
        for (const id of ids) {
          // A quoted id, or a data-theme selector; "orion" also names a panel preset, so for it only
          // a line about themes counts.
          const quoted = new RegExp(`["'\`]${id}["'\`]|data-theme=["']?${id}\\b`, "u");
          if (!quoted.test(line)) continue;
          if (id === DEFAULT_THEME_ID && !/theme/iu.test(line)) continue;
          hits.push(`${path.relative(APPS, full)}:${i + 1}: ${id}`);
        }
      });
    }
  }
  await walk(APPS);
  await walk(SHELL);
  assert.deepEqual(hits, [], "theme ids named outside the theme data");
});

test("the compositor gets the theme's window animations through wayfire.ini, and only when they change", async () => {
  const { mkdtemp, writeFile, stat } = await import("node:fs/promises");
  const os = await import("node:os");
  const { default: CompositorAnimations } = await import("../src/server/helpers/os-config/CompositorAnimations.js");
  const dir = await mkdtemp(path.join(os.tmpdir(), "theme-ux-"));
  const ini = path.join(dir, "wayfire.ini");
  await writeFile(ini, "[core]\nplugins = animate\n\n[animate]\nopen_animation = zap\nclose_animation = spin\nduration = 300\n\n[decoration]\nbutton_order = minimize maximize close\n\n[switcher]\nnext_view = <alt> KEY_TAB\nview_thumbnail_rotation = 0\nview_thumbnail_scale = 0.85\n");
  const settings = { animations: {}, panel: {}, appearance: { themeTokens: byLook("mac") } };
  const service = { appServer: null, getCurrentUserPath: () => ini, getSettings: async (name) => settings[name] };
  const helper = new CompositorAnimations(service);
  assert.ok(helper.boundSettingsNames.includes("appearance"), "a theme change rewrites the animations");
  await helper.onSettingsChanged();
  const mac = resolveThemeUx(byLook("mac")).motion.window;
  let text = await readFile(ini, "utf8");
  assert.match(text, new RegExp(`open_animation = ${mac.open}\\n`, "u"));
  assert.match(text, new RegExp(`minimize_animation = ${mac.minimize}\\n`, "u"));
  assert.match(text, new RegExp(`duration = ${mac.duration}\\n`, "u"));
  assert.match(text, /\[decoration\]\nbutton_order = minimize maximize close/u, "other sections untouched");
  // Alt+Tab: the theme's thumbnail size reaches [switcher]; its key binding stays.
  assert.match(text, /\[switcher\]\nnext_view = <alt> KEY_TAB\nview_thumbnail_rotation = 0\nview_thumbnail_scale = 0\.7\n/u);
  const before = (await stat(ini)).mtimeMs;
  await new Promise((r) => setTimeout(r, 20));
  await helper.onSettingsChanged();
  assert.equal((await stat(ini)).mtimeMs, before, "nothing changed: wayfire.ini not rewritten");
  settings.appearance = { ...settings.appearance, reducedMotion: true };
  await helper.onSettingsChanged();
  text = await readFile(ini, "utf8");
  assert.match(text, /open_animation = none\nclose_animation = none/u);
  // A carousel theme tilts the thumbnails.
  settings.appearance = { themeTokens: { ux: { switcher: { style: "carousel", scale: 2 } } } };
  await helper.onSettingsChanged();
  text = await readFile(ini, "utf8");
  assert.match(text, /view_thumbnail_rotation = 30\nview_thumbnail_scale = 1\n/u, "carousel tilts; scale is capped at 1");
});

test("Alt+Tab style comes from the theme: flat by default, unknown styles fall back", () => {
  assert.deepEqual(switcherOptions({}), { view_thumbnail_rotation: 0, view_thumbnail_scale: 0.85 }, "no ux: the switcher as it was");
  assert.deepEqual(switcherOptions({ ux: { switcher: { style: "cube", scale: 0.1 } } }), { view_thumbnail_rotation: 0, view_thumbnail_scale: 0.5 });
  for (const look of ["mac", "windows", "ubuntu"]) assert.equal(resolveThemeUx(byLook(look)).switcher.style, "flat", look);
});
