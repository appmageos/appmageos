import { savePageCopy } from "./savePageCopy.js";
import { themeUxDom, panelContrastTokens, DEFAULT_THEME_ID } from "./ThemeUx.js";

import { resolveTypography, typeScale } from "../appearance/AppearanceTokens.js";
import { readableIconColor, onAccentColor } from "../appearance/IconContrast.js";

// Panel status indicator colours. themes.css has a readable default for each per mode; a theme
// that sets its own (tokens.light/dark) gets it checked for contrast on its panel.
/** A status colour before the check: the theme's own, else the themes.css default for the mode now set. */
function statusBase(root, key, modeTokens) {
  if (modeTokens[key]) return modeTokens[key];
  if (typeof getComputedStyle !== "function") return "";
  root.style.removeProperty(key);
  return getComputedStyle(root).getPropertyValue(key).trim();
}

export const INDICATOR_STATUS_KEYS = ["--os-indicator-muted", "--os-indicator-low", "--os-indicator-mic-muted",
  "--os-indicator-mic-active", "--os-indicator-mic-wake", "--os-indicator-camera-active", "--os-indicator-remote",
  // The system monitor's metric glyphs sit on the panel too.
  "--os-metric-cpu", "--os-metric-load", "--os-metric-disk", "--os-metric-network"];

const CACHE_KEY = "appmage.appearance";

/**
 * The mode when nothing is saved or cached here: the system's own preference. A page with no
 * settings of its own -- the browser's new tab, which runs in the browser's separate web
 * session -- otherwise stayed dark in light mode. The shell sets this preference
 * from the OS mode (bridge.rs set_app_window_theme, browser.rs set_theme).
 */
export function systemMode() {
  try {
    return typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: light)").matches ? "light" : "dark";
  } catch { return "dark"; }
}

export class AppearanceManager {
  constructor({ appClient }) {
    const LoggerClass = appClient?.Logger || (typeof window !== "undefined" ? window.Logger : null);
    this.log = LoggerClass ? new LoggerClass("AppearanceManager") : { debug() {}, info() {}, warn() {}, error() {} };
    this.appClient = appClient;
    this.current = {};
    try {
      const cached = JSON.parse(localStorage.getItem(CACHE_KEY) || "{}");
      try {
        const cachedTokens = JSON.parse(localStorage.getItem("appmage.active_theme_tokens") || "null");
        if (cachedTokens) cached.themeTokens = cachedTokens;
      } catch {}
      this.apply(cached, { persist: false, emit: false });
    } catch {}

    // Cross-surface instantaneous sync via storage events across all WebKit processes
    if (typeof window !== "undefined") {
      window.addEventListener("storage", (e) => {
        if (e.key === CACHE_KEY && e.newValue) {
          try {
            const updated = JSON.parse(e.newValue);
            this.apply(updated, { persist: false, emit: true });
          } catch {}
        }
      });
    }

    // Nothing saved here: follow the system mode as it changes too.
    if (typeof window !== "undefined" && !["light", "dark"].includes(this._savedMode())) {
      window.matchMedia?.("(prefers-color-scheme: light)")?.addEventListener?.("change", () => {
        if (!["light", "dark"].includes(this._savedMode())) this.apply({ ...this.current, theme: systemMode() }, { persist: false, emit: true });
      });
    }

    this.initSocketListeners();
    // Try again when appClient finishes socket connection
    setTimeout(() => this.initSocketListeners(), 250);
    setTimeout(() => this.initSocketListeners(), 1000);
  }

  _savedMode() {
    try { return JSON.parse(localStorage.getItem(CACHE_KEY) || "{}").theme; } catch { return undefined; }
  }

  initSocketListeners() {
    const socket = this.appClient?.socket || this.appClient?.rpcClient?.socket || (typeof window !== "undefined" ? (window.appClient?.socket || window.appClient?.rpcClient?.socket) : null);
    if (!socket || this._socketBound) return;
    this._socketBound = true;

    socket.on("SETTINGS_CHANGED", (data) => {
      if (data.name === "appearance" && data.settings) {
        this.apply(data.settings, { persist: true, emit: true, replace: true });
      }
    });
    socket.on("connect", () => {
      this.syncWithServer().catch(() => {});
    });
    if (socket.connected) {
      this.syncWithServer().catch(() => {});
    }
  }

  async syncWithServer() {
    if (!this.appClient?.rpcClient) return;
    try {
      const settings = await this.appClient.rpcClient.call("OSConfigurationRpc.getSettings", { name: "appearance" });
      if (settings) {
        this.apply(settings, { persist: true, emit: true, replace: true });
      }
      // The cached theme paints the first frame; the server's copy replaces it once per page.
      // Without this, a theme that changed under the same id (an update, a sync) never reached
      // a surface that had it cached (the Ubuntu bar stayed black after its light-mode
      // colours shipped).
      if (!this._themeRefreshed && this.current.themeId) {
        this._themeRefreshed = true;
        await this.fetchThemeTokens(this.current.themeId);
      }
    } catch (err) {
      this.log.warn("Failed to fetch settings from RPC:", err);
    }
  }


  /**
   * @param {object} settings appearance values to apply
   * @param {{ persist?: boolean, emit?: boolean, replace?: boolean }} [options] replace: the settings
   *   are the server's whole appearance group, so a key it no longer has (an icon colour a style
   *   switch dropped) goes too instead of surviving from the cached copy
   */
  apply(settings = {}, { persist = true, emit = true, replace = false } = {}) {
    const previousTheme = this.current.theme;
    const previousThemeId = this.current.themeId;

    const number = (value, fallback, min, max) => {
      const parsed = Number(value);
      return Number.isFinite(parsed) ? Math.max(min, Math.min(max, parsed)) : fallback;
    };
    // One place resolves fonts and sizes (AppearanceTokens), for this manager and Settings alike.
    // The loaded theme stays while the id does; it is the theme, not one of the person's settings.
    const keptTheme = this.current.themeTokens?.id && this.current.themeTokens.id === (settings.themeId || this.current.themeId);
    const base = replace ? (keptTheme ? { themeTokens: this.current.themeTokens } : {}) : this.current;
    const pick = (key) => settings[key] ?? this.current[key];
    const typography = resolveTypography({
      uiFont: pick("uiFont"), contentFont: pick("contentFont"), terminalFont: pick("terminalFont"),
      uiFontSize: pick("uiFontSize"), contentFontSize: pick("contentFontSize"), terminalFontSize: pick("terminalFontSize"),
    });

    const normalized = {
      ...base, ...settings,
      themeId: settings.themeId || this.current.themeId || DEFAULT_THEME_ID,
      theme: ["light", "dark"].includes(settings.theme) ? settings.theme : (this.current.theme || systemMode()),
      ...typography,
      solidify: number(settings.solidify ?? this.current.solidify, 0, 0, 100)
    };
    this.current = normalized;

    const root = document.documentElement;
    root.dataset.theme = normalized.themeId;
    root.dataset.mode = normalized.theme;
    root.dataset.bsTheme = normalized.theme;
    root.dataset.contrast = normalized.contrast === "high" ? "high" : "normal";
    root.dataset.reducedMotion = String(Boolean(normalized.reducedMotion));
    root.style.colorScheme = normalized.theme;

    // Apply active theme tokens
    const themeTokens = normalized.themeTokens || {};
    root.dataset.preset = themeTokens.osPreset || "classic";

    const size = normalized.uiFontSize;
    const hexToRgb = (hex) => {
      if (!hex) return "79, 140, 255";
      const shorthandRegex = /^#?([a-f\d])([a-f\d])([a-f\d])$/i;
      const fullHex = hex.replace(shorthandRegex, (m, r, g, b) => r + r + g + g + b + b);
      const result = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(fullHex);
      return result ? `${parseInt(result[1], 16)}, ${parseInt(result[2], 16)}, ${parseInt(result[3], 16)}` : "79, 140, 255";
    };

    const modeTokens = themeTokens.tokens?.[normalized.theme] || {};

    // Clear previous inline properties starting with --os-
    for (let i = 0; i < root.style.length; i++) {
      const prop = root.style[i];
      if (prop && prop.startsWith("--os-")) {
        root.style.removeProperty(prop);
        i--;
      }
    }

    const solidifyRatio = normalized.solidify / 100;

    // Set --os-* custom properties on root element
    for (const [key, val] of Object.entries(modeTokens)) {
      let finalVal = val;
      if (solidifyRatio > 0 && typeof val === "string" && key.startsWith("--os-surface")) {
        finalVal = val.replace(/rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*([0-9.]+)\s*\)/g, (match, r, g, b, a) => {
          let origA = parseFloat(a);
          let newA = origA + (1.0 - origA) * solidifyRatio;
          return `rgba(${r}, ${g}, ${b}, ${newA})`;
        });
      }
      root.style.setProperty(key, finalVal);
    }

    // index.html writes the page's first colour on the elements themselves, for the time before the
    // stylesheets: from here on they take the theme's own, or an open window keeps the old one after a change.
    if (globalThis.window?.__appmageEarlyBackground) {
      for (const element of [root, document.body]) if (element) element.style.backgroundColor = "var(--os-surface-0, var(--os-surface-1, var(--bs-body-bg)))";
    }

    // What the theme changes beyond colours (title bar, dock, launcher, motion): data attributes
    // that theme-ux.css selects on, and custom properties. A theme without `ux` acts like its preset.
    const ux = themeUxDom(themeTokens, { reducedMotion: Boolean(normalized.reducedMotion), mode: normalized.theme });
    for (const [key, value] of Object.entries(ux.dataset)) root.dataset[key] = value;
    for (const [key, value] of Object.entries(ux.properties)) root.style.setProperty(key, value);
    // An explicit --os-window-controls-align token (older and user themes) still wins.
    if (modeTokens["--os-window-controls-align"]) root.dataset.windowAlign = modeTokens["--os-window-controls-align"];

    // Resolve active accent color (for system UI elements: buttons, selections, focus rings)
    const accent = normalized.accent || modeTokens["--os-accent-default"] || "#4f8cff";
    const rgbVal = hexToRgb(accent);

    // Resolve icon accent color (strictly for panel icons, indicators, and metrics)
    const defaultIconAccent = normalized.theme === "light" ? "#0284c7" : "#38bdf8";
    const chosenIconAccent = (normalized.iconAccent && normalized.iconAccent !== "inherit")
      ? normalized.iconAccent
      : (normalized.iconAccent === "inherit" ? accent : (modeTokens["--os-icon-accent-default"] || defaultIconAccent));
    // Panel, dock and tray icons keep at least 4.5:1 against this mode (small glyphs read like text; 3:1 left a pale violet on Orion light, 2026-12-06)'s panel.
    // Against the panel as painted: a theme's own panel colour (ux.panel.bg) wins over the mode's.
    const panelTokens = themeTokens?.ux ? panelContrastTokens(themeTokens, normalized.theme) : modeTokens;
    const iconAccent = readableIconColor(chosenIconAccent, panelTokens, normalized.theme);

    // Secondary accent defaults to icon accent
    const secondaryAccent = readableIconColor(normalized.secondaryAccent || iconAccent, panelTokens, normalized.theme);

    const tokens = {
      "--app-font-ui": normalized.uiFont,
      "--app-font-content": normalized.contentFont,
      "--app-font-terminal": normalized.terminalFont,
      "--app-font-ui-size": `${size}px`,
      "--app-font-content-size": `${normalized.contentFontSize}px`,
      "--app-font-terminal-size": `${normalized.terminalFontSize}px`,
      "--font-sans": normalized.uiFont,
      "--font-mono": normalized.terminalFont,
      "--bs-body-font-family": normalized.uiFont,
      // Bootstrap's own font variables, used by some apps, follow the same settings.
      "--bs-font-sans-serif": normalized.uiFont,
      "--bs-font-monospace": normalized.terminalFont,
      "--os-font-family": normalized.uiFont,
      "--bs-body-font-size": `${size}px`,
      "--app-accent": accent,
      "--os-accent": accent,
      // Text and icons on an accent fill stay readable whatever the accent.
      "--os-on-accent": onAccentColor(accent, modeTokens["--os-on-accent"]),
      "--os-icon-accent": iconAccent,
      "--os-accent-secondary": secondaryAccent,
      "--os-indicator-wifi": iconAccent,
      "--os-indicator-wired": iconAccent,
      "--os-indicator-bluetooth": iconAccent,
      "--os-indicator-bluetooth-on": iconAccent,
      "--os-indicator-vol-high": iconAccent,
      "--os-indicator-vol-med": iconAccent,
      "--os-indicator-vol-low": iconAccent,
      "--os-indicator-battery": iconAccent,
      "--os-indicator-battery-med": iconAccent,
      "--os-indicator-charging": iconAccent,
      "--os-indicator-power": iconAccent,
      // Status colours (red mute, orange microphone, green camera…) keep their hue but stay
      // readable on a light panel too.
      ...Object.fromEntries(INDICATOR_STATUS_KEYS.map((key) => [key, statusBase(root, key, modeTokens)]).filter(([, base]) => base)
        .map(([key, base]) => [key, readableIconColor(base, panelTokens, normalized.theme)])),
      "--os-metric-memory": iconAccent,
      "--os-metric-pressure": secondaryAccent,
      "--bs-primary": accent,
      "--bs-primary-rgb": rgbVal,
      ...typeScale(size),
      // Focus, hover and selection follow the accent the person chose, not a fixed indigo.
      "--os-focus-border": accent,
      "--os-focus-ring": `0 0 0 3px rgba(${rgbVal}, 0.3)`,
      "--os-hover-primary-bg": `rgba(${rgbVal}, 0.08)`,
      "--os-hover-primary-color": accent,
      "--os-active-bg": `rgba(${rgbVal}, 0.12)`,
      "--os-active-color": accent,
      "--os-active-border": accent,
    };

    for (const [name, value] of Object.entries(tokens)) {
      root.style.setProperty(name, value);
    }

    if (persist) {
      const persistSettings = { ...normalized };
      delete persistSettings.themeTokens;
      savePageCopy(CACHE_KEY, persistSettings);
      savePageCopy("theme", normalized.theme);
      if (normalized.themeTokens) {
        savePageCopy("appmage.active_theme_tokens", normalized.themeTokens);
      }
    }

    if (emit) {
      if (previousTheme !== normalized.theme || previousThemeId !== normalized.themeId) {
        window.dispatchEvent(new CustomEvent("themeChanged", { detail: { theme: normalized.theme, themeId: normalized.themeId } }));
      }
      window.dispatchEvent(new CustomEvent("appearanceChanged", { detail: normalized }));
    }

    // Trigger async load if theme ID changed and tokens are not yet available
    if (normalized.themeId && (!normalized.themeTokens || normalized.themeTokens.id !== normalized.themeId)) {
      this.fetchThemeTokens(normalized.themeId).catch(err => {
        this.log.error(`AppearanceManager: Failed to fetch theme tokens for ${normalized.themeId}:`, err);
      });
    }

    return normalized;
  }

  async fetchThemeTokens(themeId) {
    if (!this.appClient?.rpcClient) return;
    try {
      const themeData = await this.appClient.rpcClient.call("ThemeRpc.getTheme", { id: themeId });
      if (themeData) {
        this.current.themeTokens = themeData;
        savePageCopy("appmage.active_theme_tokens", themeData);
        this.apply(this.current, { persist: true, emit: true });
      }
    } catch (err) {
      this.log.error("Failed to fetch theme tokens via RPC:", err);
    }
  }
}
