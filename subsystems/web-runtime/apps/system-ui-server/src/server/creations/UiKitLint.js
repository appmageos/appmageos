// The UI-kit lint: styles that bypass the design tokens, so Settings (theme, accent,
// fonts, sizes, dark/light) cannot reach them -- literal colours, px font sizes, literal font
// families, px corner radii, written-out shadows and literal motion durations. One copy, used by
// the first-party ratchet test (tests/helpers/ui-token-scan.js) and by the creation run check
// (CreationChecks.js), which refuses a creation that has any.

/** A token reference with a literal fallback (`var(--x, #fff)`) is fine: the token wins. */
export function withoutTokenFallbacks(text) {
  const start = /var\(\s*--[\w-]+\s*,/gu;
  let out = "", from = 0;
  for (let match; (match = start.exec(text));) {
    let depth = 1, end = start.lastIndex;
    while (depth && end < text.length) { if (text[end] === "(") depth += 1; else if (text[end] === ")") depth -= 1; end += 1; }
    if (depth) break;
    out += `${text.slice(from, match.index)}var()`;
    from = start.lastIndex = end;
  }
  return out + text.slice(from);
}

export const RULES = {
  // `font-size: 14px` in CSS text, or `fontSize = "14px"` / `fontSize: "14px"` in JS.
  fontSize: /font-size\s*:\s*\d+(\.\d+)?px|fontSize\s*[:=]\s*["'`]\d+(\.\d+)?px/gu,
  // A literal font family instead of var(--app-font-*) / var(--font-*) / inherit.
  fontFamily: /font-family\s*:\s*(?!\s*(var\(|inherit|initial|unset|monospace\s*[;"'`}]))[^;"'`}\n]+/gu,
  // Literal colours, outside token definitions (`--name: #fff`).
  color: /#[0-9a-fA-F]{3}(?:[0-9a-fA-F]{3}(?:[0-9a-fA-F]{2})?)?\b(?![\w-])|\brgba?\(\s*\d/gu,
  // `border-radius: 8px` instead of var(--os-radius-*).
  radius: /border-radius\s*:\s*\d+(\.\d+)?px/gu,
  // A drop shadow written out instead of var(--os-shadow-*) (or none).
  shadow: /box-shadow\s*:\s*(?!\s*(none|inherit|initial|unset)\s*(!important)?\s*[;"'`}\n])[^;"'`}\n]+/gu,
  // A transition/animation with a literal non-zero duration instead of var(--os-motion-duration-*).
  motion: /(?:transition|animation)(?:-duration)?\s*:[^;"'`}\n]*?(?<![\w.-])(?:0*[1-9]\d*|\d*\.\d*[1-9]\d*)m?s\b/gu,
};

/** The parts of a value between its outer commas. */
function layersOf(value) {
  const layers = [""];
  let depth = 0;
  for (const letter of value) {
    if (letter === "(") depth += 1;
    if (letter === ")") depth -= 1;
    if (letter === "," && depth === 0) layers.push(""); else layers[layers.length - 1] += letter;
  }
  return layers.map(layer => layer.replace(/!important/u, "").trim());
}

const LOOP_SECONDS = 0.6;

/** A colour written out in a shadow: a literal, or a name such as red. One a theme gives, or the code's own value, is not. */
const hasOwnColor = layer => new RegExp(RULES.color.source, "u").test(layer)
  || (!/\bvar\(|\b(?:currentcolor|transparent)\b|\$\{/iu.test(layer) && /[a-z]{3,}/iu.test(layer.replace(/\binset\b|\drem\b/gu, "")));

/** Written-out values that a theme and the settings reach all the same, or that no token stands for. */
const FINE = {
  // A hairline's rounding is part of its shape.
  radius: text => Number.parseFloat(text.split(":")[1]) <= 3,
  // A theme's shadow; or a ring, inset line or glow around an element (no offset) in a theme colour.
  shadow: text => layersOf(text.slice(text.indexOf(":") + 1)).every(layer => /^var\([\w-]*\)$/u.test(layer) || (/^(?:inset\s+)?0(?:px)?\s+0(?:px)?\s/u.test(layer) && !hasOwnColor(layer))),
  // A loop (spinner, pulse) longer than any token: with a token, reduced motion would make it flicker at 0 ms instead of
  // stopping it (the theme's [data-reduced-motion] rule does that). And the 1 ms with which such a rule ends a motion.
  motion: text => { const [, number, unit] = /([\d.]+)(m?s)$/u.exec(text) || [], seconds = number / (unit === "ms" ? 1000 : 1); return seconds <= 0.001 || (text.startsWith("animation") && seconds > LOOP_SECONDS); },
};

const findings = (rule, text) => [...text.matchAll(RULES[rule])].filter(match => !FINE[rule]?.(match[0]));

/** The text with its comments of several lines emptied, line by line ("image/*" in code opens none). */
const withoutComments = text => text.replace(/(?<=^|\s)\/\*[\s*][\s\S]*?\*\//gu, comment => comment.replace(/[^\n]/gu, " "));

/** The written-out values per rule in one file's text, as { rule: [text] }. */
export function valuesOf(text) {
  const lines = withoutTokenFallbacks(withoutComments(text)).split("\n")
    // Token definitions and comments are not uses.
    .filter((line) => !/^\s*--[\w-]+\s*:/u.test(line) && !/^\s*(\/\/|\*|\/\*)/u.test(line));
  const body = lines.join("\n");
  const whole = match => (/^rgba?\($/u.test(match[0].replace(/\d$/u, "").trim()) ? body.slice(match.index, body.indexOf(")", match.index) + 1) : match[0].trim());
  return Object.fromEntries(Object.keys(RULES).map(rule => [rule, findings(rule, body).map(whole)]));
}

/** Counts per rule for one file's text. */
export function scanText(text) {
  return Object.fromEntries(Object.entries(valuesOf(text)).map(([rule, values]) => [rule, values.length]));
}

/** What each rule means, for a person or agent fixing it. */
export const RULE_FIXES = Object.freeze({
  fontSize: "a px font size: use the type scale, var(--os-font-size-*)",
  fontFamily: "a literal font family: use var(--app-font-*) or inherit",
  color: "a literal colour: use a theme token such as var(--os-text-primary) or var(--os-accent-default)",
  radius: "a px corner radius: use var(--os-radius-*)",
  shadow: "a written-out shadow: use var(--os-shadow-*) or none",
  motion: "a literal animation or transition duration: use var(--os-motion-duration-*)",
});

/** Every finding in one file's text: [{ rule, line, text, fix }] (at most `limit`). */
export function lintText(text, { file = "", limit = 20 } = {}) {
  const out = [];
  const lines = withoutComments(String(text)).split("\n");
  for (let i = 0; i < lines.length && out.length < limit; i += 1) {
    const raw = lines[i];
    if (/^\s*--[\w-]+\s*:/u.test(raw) || /^\s*(\/\/|\*|\/\*)/u.test(raw)) continue;
    const line = withoutTokenFallbacks(raw);
    for (const rule of Object.keys(RULES)) {
      for (const match of findings(rule, line)) {
        out.push({ rule, file, line: i + 1, text: match[0].slice(0, 80), fix: RULE_FIXES[rule] });
        if (out.length >= limit) break;
      }
    }
  }
  return out;
}

/** The --os-* names a theme file defines (`--os-name:` anywhere in it). */
export function definedTokens(cssText) {
  return new Set([...String(cssText).matchAll(/(--os-[\w-]+)\s*:/gu)].map((m) => m[1]).concat(RUNTIME_TOKENS));
}

/**
 * The creation-facing token names (app starters, the lint, agent guides) and the theme token each
 * follows. themes.css defines them for first-party pages; getThemeTokens adds them for an installed
 * app's own page, which gets only the theme's tokens (a store app's progress track
 * showed its light fallback on a dark window).
 */
export const TOKEN_ALIASES = Object.freeze({
  "--os-surface-window": "--os-surface-0",
  "--os-surface-card": "--os-surface-1",
  "--os-surface-raised": "--os-surface-2",
  "--os-border-subtle": "--os-border-color",
  "--os-accent-default": "--os-accent",
  "--os-text-on-accent": "--os-on-accent",
  "--os-motion-duration-normal": "--os-motion-duration-base",
});

/** Adds each alias the token map lacks, from the token it follows. */
export function withTokenAliases(tokens) {
  const out = { ...tokens };
  for (const [alias, source] of Object.entries(TOKEN_ALIASES)) if (out[alias] === undefined && out[source] !== undefined) out[alias] = out[source];
  return out;
}

/** Tokens the shell sets at run time rather than in the theme file (the UI font setting). */
export const RUNTIME_TOKENS = Object.freeze(["--os-font-family"]);

/**
 * Var(--os-*) references to tokens the theme never defines. The fallback then always
 * shows, whatever the theme or dark mode (a light progress track on a dark window). Tokens the
 * file defines itself count as known. [{ rule: "unknownToken", file, line, text, fix }].
 */
export function unknownTokens(text, known, { file = "", limit = 20 } = {}) {
  const own = definedTokens(text);
  const out = [];
  const lines = String(text).split("\n");
  for (let i = 0; i < lines.length && out.length < limit; i += 1) {
    if (/^\s*(\/\/|\*|\/\*)/u.test(lines[i])) continue;
    for (const match of lines[i].matchAll(/var\(\s*(--os-[\w-]+)/gu)) {
      const name = match[1];
      if (known.has(name) || own.has(name)) continue;
      out.push({ rule: "unknownToken", file, line: i + 1, text: name, fix: `${name} is not a theme token, so its fallback always shows: use one the theme defines, such as var(--os-surface-card), var(--os-text-primary) or var(--os-accent-default)` });
      if (out.length >= limit) break;
    }
  }
  return out;
}
