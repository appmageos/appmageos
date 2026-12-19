// What a theme changes beyond colours: window title bar, dock/taskbar, launcher, shell panel and
// widget skins, window frame (radius, shadow, border), blur and motion (on screen, and the
// compositor's window animations). Design: "Theme Capabilities"
// (project/docs/architecture/design/ui/theme-capabilities.md).
//
// Every look is data. A theme picks values for these general capabilities in its own JSON (`ux`)
// and picks a panel layout (`osPreset`); code never names a theme or a system it imitates. A
// theme without `ux` gets DEFAULT_UX (today's plain look). Values are checked here and unknown
// ones dropped: they end up in CSS selectors, CSS custom properties and wayfire.ini.
//
// One pure module, used by the client (AppearanceManager: data attributes + custom properties,
// drawn by theme-ux.css) and the server (CompositorAnimations: window animations).

/** The theme used when none is set or the set one is gone. The one place a theme id is named. */
import { readableIconColor } from "../appearance/IconContrast.js";

export const DEFAULT_THEME_ID = "orion";

export const WINDOW_BUTTONS = Object.freeze(["close", "minimize", "maximize"]);
export const BUTTON_SHAPES = Object.freeze(["plain", "circle", "square"]);
export const BUTTON_COLORS = Object.freeze(["neutral", "semantic"]);
export const DOCK_INDICATORS = Object.freeze(["dot", "dots", "bar", "none"]);
export const LAUNCHER_LAYOUTS = Object.freeze(["grid", "paged-grid", "menu", "fullscreen-grid"]);
/** The compositor's (Wayfire animate plugin) window animations. */
export const WINDOW_OPEN_CLOSE = Object.freeze(["none", "fade", "zoom", "fire", "zap", "spin"]);
export const WINDOW_MINIMIZE = Object.freeze(["none", "zoom", "squeezimize"]);
/** Skins: each key becomes --os-ux-<part>-<key> and is listed in data-ux-<part>. */
export const PANEL_SKIN_KEYS = Object.freeze(["bg", "color", "border", "border-color", "radius", "shadow", "button-color", "button-hover-bg", "backdrop"]);
export const WIDGET_SKIN_KEYS = Object.freeze(["bg", "border-color", "radius", "shadow", "backdrop"]);
/** In-shell window skin: the title bar (chrome) and the app's menus and popovers. The window's own
 *  corners and drop shadow are outside the page and belong to the compositor (follow-up task). */
export const WINDOW_SKIN_KEYS = Object.freeze(["chrome-bg", "chrome-border-color", "chrome-backdrop", "menu-bg", "menu-radius", "menu-shadow", "menu-backdrop"]);
export const LAUNCHER_SKIN_KEYS = Object.freeze(["bg", "radius", "backdrop", "shadow"]);
/** Quick settings: how the toggles look. */
export const QS_TILES = Object.freeze(["card", "pill", "square", "module"]);
/** The notification centre: where the calendar sits next to the notification list. */
export const NC_CALENDAR = Object.freeze(["side", "below", "above"]);
/** Alt+Tab (our compositor switcher, appmage-remote): flat row of thumbnails, or tilted carousel. */
export const SWITCHER_STYLES = Object.freeze(["flat", "carousel"]);

/** Today's look: what a theme gets for anything its `ux` leaves out. */
export const DEFAULT_UX = Object.freeze({
  titlebar: {
    side: "right", buttons: ["minimize", "maximize", "close"], shape: "plain", buttonSize: 22,
    colors: "neutral", glyphs: "always", closeHover: "danger", title: "none", height: 0, gap: 0,
  },
  dock: { magnify: false, magnifyScale: 1.3, indicator: "dot", bounce: false, align: "auto", fullHeight: false, appsButton: "none", iconScale: 0.44, tiles: "wide" },
  launcher: { layout: "grid", align: "start", categories: true, pinned: false, recent: false },
  panel: { buttons: "default", verticalAlign: "center" },
  // Quick settings: sliders or toggles first; the battery/session row at the top or the bottom;
  // toggle look; toggles per row; sliders in one block or one card each.
  quickSettings: { order: "sliders-first", sessionRow: "top", tiles: "card", columns: 2, sliders: "block" },
  // Notification centre: calendar beside, below or above the list; notifications grouped by app.
  notifications: { calendar: "side", group: "none" },
  // Alt+Tab: thumbnail style and size (fraction of the fitted size). Written to wayfire.ini
  // [switcher] by CompositorAnimations, like the window animations.
  switcher: { style: "flat", scale: 0.85 },
  blur: true,
  motion: { window: null },
});

const pick = (value, allowed, fallback) => (allowed.includes(value) ? value : fallback);
const num = (value, min, max, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};
const ms = (value) => {
  const m = /^(\d{1,4})ms$/u.exec(String(value ?? "").trim());
  return m ? `${Math.min(2000, Number(m[1]))}ms` : null;
};
const EASING = /^(ease|ease-in|ease-out|ease-in-out|linear|cubic-bezier\(\s*-?[\d.]+\s*,\s*-?[\d.]+\s*,\s*-?[\d.]+\s*,\s*-?[\d.]+\s*\))$/u;
/** A CSS value from theme data: bounded, and nothing that could end the declaration or rule. */
const cssValue = (value) => (typeof value === "string" && value.length <= 240 && !/[;{}<>\\]|\/\*/u.test(value) ? value.trim() : null);
const bool = (value, fallback) => (typeof value === "boolean" ? value : fallback);

/**
 * The panel's own colour in a mode when the theme paints it (the first colour of a gradient),
 * else null: the panel then shows the mode's --os-panel-bg. Panel text and icons are made
 * readable against this, not against the mode's surface (a black Ubuntu bar in light
 * mode, a light Nordic bar in dark mode, the transparent Silk bar).
 */
export function themePanelBackground(theme, mode = "dark") {
  const bg = resolveThemeUx(theme, { mode }).panel.skin.bg;
  if (!bg) return null;
  if (/^transparent$/iu.test(bg)) return "rgba(0, 0, 0, 0)";
  const m = bg.match(/#[0-9a-f]{6}\b|#[0-9a-f]{3}\b|rgba?\([^)]*\)/iu);
  return m ? m[0] : null;
}

/** Mode tokens with the panel colour the theme paints, for contrast checks. */
export function panelContrastTokens(theme, mode = "dark") {
  const m = mode === "light" ? "light" : "dark";
  const tokens = { ...(theme?.tokens?.[m] || {}) };
  const bg = themePanelBackground(theme, m);
  if (bg) tokens["--os-panel-bg"] = bg;
  return tokens;
}

/** A skin for a colour mode: {key: cssValue}. A value may be one string or {light, dark}. */
function skin(source, keys, mode) {
  const out = {};
  for (const key of keys) {
    const raw = source?.[key];
    const value = cssValue(raw && typeof raw === "object" ? raw[mode] : raw);
    if (value) out[key] = value;
  }
  return out;
}

/** The window animations a theme asks the compositor for, or null to leave the compositor's own. */
function windowMotion(w) {
  if (!w || typeof w !== "object") return null;
  return {
    open: pick(w.open, WINDOW_OPEN_CLOSE, "zoom"),
    close: pick(w.close, WINDOW_OPEN_CLOSE, "fade"),
    minimize: pick(w.minimize, WINDOW_MINIMIZE, "squeezimize"),
    duration: Math.round(num(w.duration, 80, 1000, 300)),
  };
}

/** The window buttons in order: 1-3 distinct known buttons, close always among them. */
function buttonList(asked) {
  const list = Array.isArray(asked) ? [...new Set(asked.filter((b) => WINDOW_BUTTONS.includes(b)))] : [];
  return list.includes("close") ? list : [...DEFAULT_UX.titlebar.buttons];
}

/**
 * A theme's behaviour, complete and checked: its own `ux` over DEFAULT_UX.
 * @param {object} theme  the theme JSON (or the cached themeTokens): {ux?}
 * @param {{mode?: "light"|"dark"}} [options]
 */
export function resolveThemeUx(theme = {}, { mode = "dark" } = {}) {
  const ux = theme?.ux && typeof theme.ux === "object" ? theme.ux : {};
  const m = mode === "light" ? "light" : "dark";
  const D = DEFAULT_UX;
  const tb = { ...D.titlebar, ...(ux.titlebar || {}) };
  const dock = { ...D.dock, ...(ux.dock || {}) };
  const launcher = { ...D.launcher, ...(ux.launcher || {}) };
  const panel = { ...D.panel, ...(ux.panel || {}) };
  const qs = { ...D.quickSettings, ...(ux.quickSettings || {}) };
  const nc = { ...D.notifications, ...(ux.notifications || {}) };
  const sw = { ...D.switcher, ...(ux.switcher || {}) };
  const motion = ux.motion && typeof ux.motion === "object" ? ux.motion : {};
  return {
    titlebar: {
      side: pick(tb.side, ["left", "right"], D.titlebar.side),
      buttons: buttonList(tb.buttons),
      shape: pick(tb.shape, BUTTON_SHAPES, D.titlebar.shape),
      buttonSize: Math.round(num(tb.buttonSize, 10, 48, D.titlebar.buttonSize)),
      colors: pick(tb.colors, BUTTON_COLORS, D.titlebar.colors),
      glyphs: pick(tb.glyphs, ["always", "hover"], D.titlebar.glyphs),
      closeHover: pick(tb.closeHover, ["danger", "none"], D.titlebar.closeHover),
      title: pick(tb.title, ["none", "start", "center"], D.titlebar.title),
      height: Math.round(num(tb.height, 0, 56, 0)), // 0: the app chrome's own height
      gap: Math.round(num(tb.gap, 0, 16, 0)),
    },
    dock: {
      magnify: bool(dock.magnify, false),
      magnifyScale: num(dock.magnifyScale, 1, 1.6, D.dock.magnifyScale),
      indicator: pick(dock.indicator, DOCK_INDICATORS, D.dock.indicator),
      bounce: bool(dock.bounce, false),
      align: pick(dock.align, ["auto", "start", "center"], "auto"),
      fullHeight: bool(dock.fullHeight, false),
      appsButton: pick(dock.appsButton, ["none", "start", "end"], "none"),
      // The icon's size as a share of the dock's row, and its tiles: "wide" (a panel-height-wide
      // slot per app, the AppMage look) or "compact" (the icon plus a little padding, tight like a
      // macOS dock or the Windows 11 taskbar).
      iconScale: num(dock.iconScale, 0.3, 0.85, D.dock.iconScale),
      tiles: pick(dock.tiles, ["wide", "compact"], D.dock.tiles),
    },
    launcher: {
      layout: pick(launcher.layout, LAUNCHER_LAYOUTS, D.launcher.layout),
      align: pick(launcher.align, ["start", "center"], D.launcher.align),
      categories: bool(launcher.categories, true),
      pinned: bool(launcher.pinned, false),
      recent: bool(launcher.recent, false),
      // Recently opened files under the apps (Windows Start's Recommended).
      recommended: bool(launcher.recommended, false),
      skin: skin(launcher, LAUNCHER_SKIN_KEYS, m),
    },
    panel: {
      buttons: pick(panel.buttons, ["default", "compact"], "default"),
      verticalAlign: pick(panel.verticalAlign, ["center", "start"], "center"),
      skin: skin(panel, PANEL_SKIN_KEYS, m),
      // The current workspace's pill: the accent, or the panel's text colour (GNOME).
      workspaceIndicator: pick(ux.workspaceIndicator, ["accent", "mono"], "accent"),
    },
    quickSettings: {
      order: pick(qs.order, ["sliders-first", "toggles-first"], D.quickSettings.order),
      sessionRow: pick(qs.sessionRow, ["top", "bottom"], D.quickSettings.sessionRow),
      tiles: pick(qs.tiles, QS_TILES, D.quickSettings.tiles),
      columns: Math.round(num(qs.columns, 2, 4, D.quickSettings.columns)),
      sliders: pick(qs.sliders, ["block", "cards"], D.quickSettings.sliders),
    },
    notifications: {
      calendar: pick(nc.calendar, NC_CALENDAR, D.notifications.calendar),
      group: pick(nc.group, ["none", "app"], D.notifications.group),
    },
    switcher: {
      style: pick(sw.style, SWITCHER_STYLES, D.switcher.style),
      scale: Math.round(num(sw.scale, 0.5, 1, D.switcher.scale) * 100) / 100,
    },
    widget: { skin: skin(ux.widget, WIDGET_SKIN_KEYS, m) },
    window: { skin: skin(ux.window, WINDOW_SKIN_KEYS, m) },
    blur: ux.blur !== false,
    motion: {
      // UI motion over the theme's --os-motion-* tokens; null keeps the token as the theme set it.
      fast: ms(motion.fast),
      base: ms(motion.base),
      slow: ms(motion.slow),
      easing: EASING.test(String(motion.easing || "")) ? motion.easing : null,
      spring: EASING.test(String(motion.spring || "")) ? motion.spring : null,
      window: windowMotion(motion.window),
    },
  };
}

/**
 * What the page sets for a theme's behaviour: data attributes on <html> (theme-ux.css selects on
 * them) and CSS custom properties. Reduced motion turns dock magnification and bounce off.
 */
export function themeUxDom(theme, { reducedMotion = false, mode = "dark" } = {}) {
  const ux = resolveThemeUx(theme, { mode });
  const tb = ux.titlebar;
  const skins = { panel: { ...ux.panel.skin }, widget: ux.widget.skin, window: ux.window.skin, launcher: ux.launcher.skin };
  // A theme that paints its panel gets text and button colours that read on it (4.5:1), whatever
  // the mode's own text colour is: they keep their hue and only move in lightness.
  if (skins.panel.bg) {
    const m = mode === "light" ? "light" : "dark";
    const tokens = panelContrastTokens(theme, m);
    const text = skins.panel.color || tokens["--os-text-primary"];
    if (text) skins.panel.color = readableIconColor(text, tokens, m);
    if (skins.panel["button-color"]) skins.panel["button-color"] = readableIconColor(skins.panel["button-color"], tokens, m);
  }
  const dataset = {
    titlebarSide: tb.side,
    windowAlign: tb.side,
    tbButtons: tb.buttons.join(" "),
    tbShape: tb.shape,
    tbColors: tb.colors,
    tbGlyphs: tb.glyphs,
    tbCloseHover: tb.closeHover,
    tbTitle: tb.title,
    tbHeight: String(tb.height > 0),
    dockMagnify: String(ux.dock.magnify && !reducedMotion),
    dockBounce: String(ux.dock.bounce && !reducedMotion),
    dockIndicator: ux.dock.indicator,
    dockAlign: ux.dock.align,
    dockFullHeight: String(ux.dock.fullHeight),
    dockAppsButton: ux.dock.appsButton,
    dockTiles: ux.dock.tiles,
    launcher: ux.launcher.layout,
    launcherAlign: ux.launcher.align,
    launcherCategories: String(ux.launcher.categories),
    launcherPinned: String(ux.launcher.pinned),
    launcherRecent: String(ux.launcher.recent),
    launcherRecommended: String(ux.launcher.recommended),
    panelButtons: ux.panel.buttons,
    panelVerticalAlign: ux.panel.verticalAlign,
    workspaceIndicator: ux.panel.workspaceIndicator,
    shellBlur: String(ux.blur),
    qsOrder: ux.quickSettings.order,
    qsSessionRow: ux.quickSettings.sessionRow,
    qsTiles: ux.quickSettings.tiles,
    qsSliders: ux.quickSettings.sliders,
    ncCalendar: ux.notifications.calendar,
    ncGroup: ux.notifications.group,
  };
  const properties = {
    "--os-ux-tb-button-size": `${tb.buttonSize}px`,
    "--os-ux-tb-gap": `${tb.gap}px`,
    "--os-ux-dock-magnify-scale": String(ux.dock.magnifyScale),
    "--os-ux-dock-icon-scale": String(ux.dock.iconScale),
    "--os-ux-qs-columns": String(ux.quickSettings.columns),
    "--os-ux-dock-magnify-neighbour": String(Math.round((1 + (ux.dock.magnifyScale - 1) * 0.45) * 1000) / 1000),
  };
  if (tb.height > 0) properties["--os-ux-tb-height"] = `${tb.height}px`;
  tb.buttons.forEach((button, i) => { properties[`--os-ux-order-${button}`] = String(i + 1); });
  for (const [part, values] of Object.entries(skins)) {
    dataset[`ux${part[0].toUpperCase()}${part.slice(1)}`] = Object.keys(values).join(" ");
    for (const [key, value] of Object.entries(values)) properties[`--os-ux-${part}-${key}`] = value;
  }
  if (ux.motion.fast) properties["--os-motion-duration-fast"] = ux.motion.fast;
  if (ux.motion.base) properties["--os-motion-duration-base"] = ux.motion.base;
  if (ux.motion.slow) properties["--os-motion-duration-slow"] = ux.motion.slow;
  if (ux.motion.easing) properties["--os-motion-easing-standard"] = ux.motion.easing;
  if (ux.motion.spring) properties["--os-motion-easing-spring"] = ux.motion.spring;
  return { ux, dataset, properties };
}

/**
 * The compositor's window animations: the person's own choices (animations settings) win over the
 * theme's, and reduced motion turns them off. Returns {open, close, minimize, duration}.
 */
export function windowAnimations(theme, animations = {}, { reducedMotion = false } = {}) {
  const own = (key) => (animations?.[key] !== undefined && animations[key] !== null && animations[key] !== "" ? animations[key] : undefined);
  const fromTheme = resolveThemeUx(theme).motion.window || {};
  const duration = own("duration") !== undefined ? Number(own("duration")) : (fromTheme.duration ?? 300);
  if (reducedMotion) return { open: "none", close: "none", minimize: "none", duration };
  return {
    open: own("open") ?? fromTheme.open ?? "zap",
    close: own("close") ?? fromTheme.close ?? "spin",
    minimize: own("minimize") ?? fromTheme.minimize ?? "squeezimize",
    duration,
  };
}

/** The Alt+Tab switcher options for wayfire.ini [switcher], from the theme. */
export function switcherOptions(theme) {
  const sw = resolveThemeUx(theme).switcher;
  return { view_thumbnail_rotation: sw.style === "carousel" ? 30 : 0, view_thumbnail_scale: sw.scale };
}
