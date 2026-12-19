// Brand kits: the colours, fonts and logo every brand template draws with, as one reusable set.
//
// The AppMageOS kit takes its tokens from the OS theme where they exist (system-ui-server
// client/assets/themes.css, dark theme): violet primary (--bs-primary), indigo secondary
// (--os-accent-secondary), the near-black body (--bs-body-bg), heading ink (--bs-heading-color),
// Outfit for display (--os-font-display) and Inter for UI text (--os-font-ui). The lilac-to-cyan
// gradient is the wordmark's own (/usr/share/appmage/logo.png).
//
// A document picks a kit with `document.style.brandKit` and may override single tokens with
// `document.style.brand` ({colors: {...}, fonts: {...}, logo: "asset:<id>"}). The compiler resolves
// that into `plan.brand`; templates that declare `"brand": true` get it as CSS variables, @font-face
// rules and `window.__STUDIO_BRAND__`. Pure: no I/O.
//
// CSS variables: every colour is `--brand-<name>` (`color: var(--brand-text)`), the font stacks are
// `--brand-font-display|text|mono` (`font: 700 1em var(--brand-font-display)`), plus `--brand-gradient` and
// `--brand-logo`. The two families never share a name: a font stack once overwrote the `text` colour, and
// every title drawn in it came out black (seen live, STUDIO-reel).

const FONT_DIR = "/usr/share/appmage/web-runtime/apps/system-ui-server/src/client/assets/fonts";

export const BRAND_KITS = Object.freeze({
  appmageos: Object.freeze({
    id: "appmageos",
    name: "AppMageOS",
    tagline: "Built for the AI-native era",
    colors: Object.freeze({
      ink: "#08090c",        // --bs-body-bg (dark)
      deep: "#100d24",       // the logo tile's night violet
      surface: "#10121a",    // --bs-secondary-bg
      panel: "rgba(14,15,24,0.88)",
      text: "#f1f5f9",       // --bs-heading-color
      muted: "#a3adc2",
      accent: "#8b5cf6",     // --bs-primary
      accent2: "#38bdf8",    // the wordmark's "OS" cyan
      lilac: "#a78bfa",      // the wordmark's "AppMage" lilac
      indigo: "#818cf8",     // --os-accent-secondary
      success: "#10b981",    // --bs-success
    }),
    gradient: "linear-gradient(100deg, #a78bfa 0%, #818cf8 48%, #38bdf8 100%)",
    fonts: Object.freeze({
      display: "Outfit",
      text: "Inter",
      mono: "JetBrains Mono",
      faces: Object.freeze([
        ["Outfit", 500, "outfit-500.woff2"], ["Outfit", 600, "outfit-600.woff2"], ["Outfit", 700, "outfit-700.woff2"],
        ["Inter", 400, "inter-regular.woff2"], ["Inter", 500, "inter-500.woff2"], ["Inter", 600, "inter-600.woff2"], ["Inter", 700, "inter-700.woff2"],
        ["JetBrains Mono", 500, "jetbrains-mono-500.woff2"],
      ].map(([family, weight, file]) => Object.freeze({ family, weight, src: `file://${FONT_DIR}/${file}` }))),
    }),
    // The logo file holds the mark (left, 235 of 930 px) and the wordmark.
    logo: Object.freeze({ src: "file:///usr/share/appmage/logo.png", width: 930, height: 330, markWidth: 235 }),
    source: "OS theme tokens (themes.css dark: --bs-primary, --os-accent-secondary, --bs-body-bg, --bs-heading-color, --os-font-display, --os-font-ui) and the AppMageOS logo",
  }),
});

export const DEFAULT_KIT = "appmageos";
const HEX = /^#[0-9a-fA-F]{3,8}$|^rgba?\([\d\s.,%]+\)$/;
const COLOR_NAME = /^[a-z][a-z0-9]{0,23}$/;
/** Colour names that would collide with the kit's other CSS variables. */
const RESERVED_COLORS = new Set(["gradient", "logo"]);

/**
 * The resolved kit for a document: `style.brandKit` (default AppMageOS) with `style.brand`
 * overrides. Unknown kits and malformed tokens are reported in `problems`, never guessed.
 * `assets` (id -> asset) lets a document use its own logo image (`logo: "asset:<id>"`).
 */
export function resolveBrand(style = {}, { assets = new Map(), problems = [] } = {}) {
  const id = style.brandKit ?? DEFAULT_KIT;
  const kit = BRAND_KITS[id];
  if (!kit) {
    problems.push(`brand kit '${id}' does not exist (kits: ${Object.keys(BRAND_KITS).join(", ")})`);
    return brandOf(BRAND_KITS[DEFAULT_KIT]);
  }
  const over = style.brand && typeof style.brand === "object" ? style.brand : {};
  const colors = { ...kit.colors };
  for (const [k, v] of Object.entries(over.colors ?? {})) {
    if (!COLOR_NAME.test(k) || RESERVED_COLORS.has(k) || k.startsWith("font")) problems.push(`style.brand.colors.${k}: not a usable colour name (lowercase letters and digits; not gradient, logo or font…)`);
    else if (typeof v === "string" && HEX.test(v)) colors[k] = v;
    else problems.push(`style.brand.colors.${k}: '${v}' is not a CSS colour like #8b5cf6`);
  }
  let logo = kit.logo;
  if (typeof over.logo === "string") {
    const asset = over.logo.startsWith("asset:") ? assets.get(over.logo.slice(6)) : null;
    if (asset?.kind === "image" && asset.media) logo = { src: `../${asset.media}`, width: asset.facts?.width ?? 0, height: asset.facts?.height ?? 0, markWidth: 0 };
    else problems.push(`style.brand.logo: '${over.logo}' is not an image asset of this document`);
  }
  const fonts = { ...kit.fonts, ...pick(over.fonts, ["display", "text", "mono"]) };
  const gradient = typeof over.gradient === "string" ? over.gradient : (over.colors ? `linear-gradient(100deg, ${colors.lilac} 0%, ${colors.indigo} 48%, ${colors.accent2} 100%)` : kit.gradient);
  return brandOf({ ...kit, colors, fonts, logo, gradient, tagline: typeof over.tagline === "string" ? over.tagline : kit.tagline });
}

function pick(obj, keys) {
  return Object.fromEntries(Object.entries(obj ?? {}).filter(([k, v]) => keys.includes(k) && typeof v === "string" && v.length < 80));
}

function brandOf(kit) {
  return { id: kit.id, name: kit.name, tagline: kit.tagline, colors: { ...kit.colors }, gradient: kit.gradient,
    fonts: { display: kit.fonts.display, text: kit.fonts.text, mono: kit.fonts.mono, faces: kit.fonts.faces.map(f => ({ ...f })) }, logo: { ...kit.logo } };
}

const cssString = v => `"${String(v).replace(/["\\\n]/g, "")}"`;

/** The `<style>` and `<script>` a brand template gets in its head. */
export function brandHead(brand) {
  if (!brand) return "";
  const faces = brand.fonts.faces.map(f => `@font-face { font-family: ${cssString(f.family)}; font-weight: ${f.weight}; font-style: normal; src: url(${cssString(f.src)}) format("woff2"); }`).join("\n");
  const vars = Object.entries(brand.colors).map(([k, v]) => `--brand-${k}: ${v};`).join(" ");
  const fallback = `"Noto Sans", "Noto Sans Arabic", "Noto Sans Tamil", "Noto Sans Devanagari", system-ui, sans-serif`;
  const json = JSON.stringify(brand).replace(/</g, "\\u003c");
  return `<style>${faces}
:root { ${vars} --brand-gradient: ${brand.gradient}; --brand-font-display: ${cssString(brand.fonts.display)}, ${cssString(brand.fonts.text)}, ${fallback};
  --brand-font-text: ${cssString(brand.fonts.text)}, ${fallback}; --brand-font-mono: ${cssString(brand.fonts.mono)}, monospace; --brand-logo: url(${cssString(brand.logo.src)}); }
</style>
<script>window.__STUDIO_BRAND__ = ${json};</script>`;
}

/** What an agent needs to know about the kits (os-cfg studio brand). */
export function describeKits() {
  return Object.values(BRAND_KITS).map(k => ({ id: k.id, name: k.name, tagline: k.tagline, colors: { ...k.colors }, gradient: k.gradient,
    fonts: { display: k.fonts.display, text: k.fonts.text, mono: k.fonts.mono }, logo: k.logo.src, source: k.source }));
}
