// Panel, dock and tray icons stay readable on the panel in every theme and mode (
// in Orion light mode the panel icons, a light purple chosen in dark mode, were barely visible).
// The person's icon colour keeps its hue; only its lightness moves until it reaches 4.5:1 against
// the panel surface (WCAG 2.x non-text contrast).

/** "#rgb", "#rrggbb", "rgb()/rgba()" -> [r, g, b, a], or null. */
export function parseColor(value) {
  const text = String(value || "").trim();
  let m = text.match(/^#([0-9a-f]{3})$/iu);
  if (m) return [...m[1]].map((c) => parseInt(c + c, 16)).concat(1);
  m = text.match(/^#([0-9a-f]{6})$/iu);
  if (m) return [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16)).concat(1);
  m = text.match(/^rgba?\(([^)]+)\)$/iu);
  if (m) {
    const parts = m[1].split(/[\s,/]+/u).filter(Boolean).map(Number);
    if (parts.length >= 3 && parts.slice(0, 3).every(Number.isFinite)) return [...parts.slice(0, 3), Number.isFinite(parts[3]) ? parts[3] : 1];
  }
  return null;
}

const channel = (v) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
export const luminance = ([r, g, b]) => 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
export function contrastRatio(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}
const over = (top, under) => [0, 1, 2].map((i) => top[i] * top[3] + under[i] * (1 - top[3])).concat(1);
const hex = (rgb) => `#${rgb.slice(0, 3).map((v) => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, "0")).join("")}`;

/** The panel's colour as seen: its (translucent) background over the mode's base surface. */
export function panelSurface(modeTokens = {}, mode = "dark") {
  const base = parseColor(modeTokens["--os-surface-0"]) || (mode === "light" ? [255, 255, 255, 1] : [0, 0, 0, 1]);
  const panel = parseColor(modeTokens["--os-panel-bg"]) || parseColor(modeTokens["--os-surface-1"]) || base;
  return over(panel, over(base, mode === "light" ? [255, 255, 255, 1] : [0, 0, 0, 1]));
}

/**
 * The icon colour, darkened (light mode) or lightened (dark mode) just enough for `min`:1
 * against the panel. Colours that already pass, or can't be parsed, come back unchanged.
 */
export function readableIconColor(color, modeTokens = {}, mode = "dark", min = 4.5) {
  const rgb = parseColor(color);
  if (!rgb) return color;
  const bg = panelSurface(modeTokens, mode);
  if (contrastRatio(rgb, bg) >= min) return color;
  const target = luminance(bg) > 0.4 ? [0, 0, 0] : [255, 255, 255];
  for (let t = 0.02; t <= 1.0001; t += 0.02) {
    const mixed = [0, 1, 2].map((i) => Math.round(rgb[i] + (target[i] - rgb[i]) * t));
    if (contrastRatio(mixed, bg) >= min) return hex(mixed);
  }
  return hex(target);
}

/**
 * Text and icons drawn on the accent colour (an active Quick Settings tile, today in
 * the calendar). White while it reaches 4.5:1 on the accent; otherwise whichever of white and
 * near-black reads better (Yaru's orange, Slate's light blue in dark mode). A theme's own
 * --os-on-accent is kept when it reaches 4.5:1.
 */
export function onAccentColor(accent, themeValue = null) {
  const fill = parseColor(accent);
  if (!fill) return themeValue || "#ffffff";
  const own = parseColor(themeValue);
  if (own && contrastRatio(own, fill) >= 4.5) return themeValue;
  const white = [255, 255, 255, 1], ink = [17, 17, 17, 1];
  if (contrastRatio(white, fill) >= 4.5) return "#ffffff";
  return contrastRatio(ink, fill) > contrastRatio(white, fill) ? "#111111" : "#ffffff";
}
