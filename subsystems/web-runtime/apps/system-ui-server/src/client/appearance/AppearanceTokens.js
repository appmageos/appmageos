export const OS_TYPOGRAPHY_DEFAULTS = Object.freeze({
  uiFont: "Noto Sans, sans-serif",
  uiFontSize: 14,
  contentFont: "Noto Sans, sans-serif",
  contentFontSize: 14,
  terminalFont: "JetBrains Mono, Noto Sans Mono, monospace",
  terminalFontSize: 13
});

export const OS_FONT_SUGGESTIONS = Object.freeze([
  "Noto Sans, sans-serif",
  "Noto Sans CJK, Noto Sans, sans-serif",
  "JetBrains Mono, Noto Sans Mono, monospace",
  "Noto Sans Mono, monospace"
]);

const FONT_LIMITS = Object.freeze({
  uiFontSize: [11, 22],
  contentFontSize: [10, 32],
  terminalFontSize: [9, 28]
});

function fontValue(value, fallback) {
  const font = String(value || "").trim();
  return font && /^[\w\s,'".-]{1,120}$/.test(font) ? font : fallback;
}

function sizeValue(value, key) {
  const [min, max] = FONT_LIMITS[key];
  const size = Number(value);
  return Number.isFinite(size)
    ? Math.max(min, Math.min(max, size))
    : OS_TYPOGRAPHY_DEFAULTS[key];
}

export function resolveTypography(settings = {}) {
  return {
    uiFont: fontValue(settings.uiFont, OS_TYPOGRAPHY_DEFAULTS.uiFont),
    uiFontSize: sizeValue(settings.uiFontSize, "uiFontSize"),
    contentFont: fontValue(settings.contentFont, OS_TYPOGRAPHY_DEFAULTS.contentFont),
    contentFontSize: sizeValue(settings.contentFontSize, "contentFontSize"),
    terminalFont: fontValue(settings.terminalFont, OS_TYPOGRAPHY_DEFAULTS.terminalFont),
    terminalFontSize: sizeValue(settings.terminalFontSize, "terminalFontSize")
  };
}

/**
 * The type scale for a UI font size in px: every --os-text-* step, so one setting resizes all
 * text in the shell and the apps (they use these tokens, never px).
 */
export function typeScale(size = OS_TYPOGRAPHY_DEFAULTS.uiFontSize) {
  const px = (ratio) => `${Math.round(size * ratio * 100) / 100}px`;
  return {
    "--os-text-2xs": px(0.8),
    "--os-text-xs": px(0.857),
    "--os-text-sm": px(0.929),
    "--os-text-base": px(1),
    "--os-text-md": px(1.143),
    "--os-text-lg": px(1.286),
    "--os-text-xl": px(1.429),
    "--os-text-2xl": px(1.714),
    "--os-text-3xl": px(2.286),
  };
}

/**
 * Tokens a separate document needs (an email body or preview in an iframe has none of the
 * page's stylesheets). Read from this page as they are now.
 */
export const FRAME_TOKENS = Object.freeze([
  ...Object.keys(typeScale()),
  "--app-font-ui", "--app-font-content", "--app-font-terminal", "--app-font-ui-size", "--app-font-content-size", "--app-font-terminal-size",
  "--os-radius-xs", "--os-radius-sm", "--os-radius-md", "--os-radius-lg", "--os-radius-xl", "--os-radius-pill",
  "--os-text-primary", "--os-text-secondary", "--os-text-muted", "--os-accent", "--os-on-accent",
  "--os-danger", "--os-success", "--os-warning", "--os-info", "--os-border-color",
  "--os-on-color", "--os-shadow-color", "--os-scrim-color", "--os-accent-strong",
  "--os-surface-0", "--os-surface-1", "--os-surface-2", "--os-surface-3",
]);

/** `:root { ... }` with this page's current token values, for a srcdoc/iframe document. */
export function frameTokenCss(root = globalThis.document?.documentElement) {
  if (!root || typeof getComputedStyle !== "function") return "";
  const computed = getComputedStyle(root);
  const decls = FRAME_TOKENS
    .map((name) => [name, computed.getPropertyValue(name).trim()])
    .filter(([, value]) => value && !/[<>{}]/u.test(value))
    .map(([name, value]) => `${name}: ${value};`);
  return decls.length ? `:root { ${decls.join(" ")} }` : "";
}

/**
 * A token colour as a concrete value a canvas can draw with (`var()` and `color-mix()` resolved
 * in the context of `element`, so its light/dark/contrast scope applies). Optional `percent`
 * mixes it toward transparent.
 */
export function tokenColor(expression, element = globalThis.document?.documentElement, percent = 100) {
  const doc = element?.ownerDocument || globalThis.document;
  if (!doc?.createElement || typeof getComputedStyle !== "function") return "";
  const probe = doc.createElement("span");
  probe.style.display = "none";
  probe.style.color = percent >= 100 ? expression : `color-mix(in srgb, ${expression} ${percent}%, transparent)`;
  (element?.appendChild ? element : doc.documentElement).appendChild(probe);
  const value = getComputedStyle(probe).color;
  probe.remove();
  return value;
}

/**
 * Keeps a same-origin iframe document (an email body, a preview) on the page's current tokens:
 * writes them into a `<style>` in the frame now, after each load, and on every appearance change
 * (font, size, accent, light/dark, contrast). Returns a function that stops following.
 */
export function followFrameTokens(iframe, root = globalThis.document?.documentElement) {
  const write = () => {
    let doc = null;
    try { doc = iframe.contentDocument; } catch { return; }
    if (!doc?.head) return;
    let style = doc.getElementById("os-frame-tokens");
    if (!style) {
      style = doc.createElement("style");
      style.id = "os-frame-tokens";
      doc.head.prepend(style);
    }
    style.textContent = frameTokenCss(root);
    if (root?.dataset?.bsTheme) doc.documentElement.dataset.bsTheme = root.dataset.bsTheme;
  };
  write();
  iframe.addEventListener("load", write);
  globalThis.addEventListener?.("appearanceChanged", write);
  return () => {
    iframe.removeEventListener("load", write);
    globalThis.removeEventListener?.("appearanceChanged", write);
  };
}

export function applyTypographyTokens(settings = {}, root = document.documentElement) {
  const typography = resolveTypography(settings);
  for (const [name, value] of Object.entries(typeScale(typography.uiFontSize))) root.style.setProperty(name, value);
  root.style.setProperty("--app-font-ui", typography.uiFont);
  root.style.setProperty("--app-font-content", typography.contentFont);
  root.style.setProperty("--app-font-terminal", typography.terminalFont);
  root.style.setProperty("--app-font-ui-size", `${typography.uiFontSize}px`);
  root.style.setProperty("--app-font-content-size", `${typography.contentFontSize}px`);
  root.style.setProperty("--app-font-terminal-size", `${typography.terminalFontSize}px`);

  // Framework compatibility aliases. New OS components should use the semantic tokens above.
  root.style.setProperty("--font-sans", typography.uiFont);
  root.style.setProperty("--font-mono", typography.terminalFont);
  root.style.setProperty("--bs-body-font-family", typography.uiFont);
  root.style.setProperty("--bs-font-sans-serif", typography.uiFont);
  root.style.setProperty("--bs-font-monospace", typography.terminalFont);
  root.style.setProperty("--os-font-family", typography.uiFont);
  root.style.setProperty("--bs-body-font-size", `${typography.uiFontSize}px`);
  return typography;
}
