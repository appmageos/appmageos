// The UI-kit lint: styles that bypass the design tokens, so Settings (theme, accent,
// fonts, sizes, dark/light) cannot reach them -- literal colours, px font sizes, literal font
// families, px corner radii, written-out shadows and literal motion durations. One copy, used by
// the first-party ratchet test (tests/helpers/ui-token-scan.js) and by the creation run check
// (CreationChecks.js), which refuses a creation that has any.

/** A token reference with a literal fallback (`var(--x, #fff)`) is fine: the token wins. */
export function withoutTokenFallbacks(text) {
  let out = text;
  for (let i = 0; i < 4; i += 1) out = out.replace(/var\(\s*--[\w-]+\s*,[^()]*(\([^()]*\))*[^()]*\)/gu, "var()");
  return out;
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
  // A shadow written out instead of var(--os-shadow-*) (or none).
  shadow: /box-shadow\s*:\s*(?!\s*(var\(--os-shadow-[\w-]+\)|none|inherit|initial|unset)\s*(!important)?\s*[;"'`}\n])[^;"'`}\n]+/gu,
  // A transition/animation with a literal non-zero duration instead of var(--os-motion-duration-*).
  motion: /(?:transition|animation)(?:-duration)?\s*:[^;"'`}\n]*?(?<![\w.-])(?:0*[1-9]\d*|\d*\.\d*[1-9]\d*)m?s\b/gu,
};

/** Counts per rule for one file's text. */
export function scanText(text) {
  const lines = withoutTokenFallbacks(text).split("\n")
    // Token definitions and comments are not uses.
    .filter((line) => !/^\s*--[\w-]+\s*:/u.test(line) && !/^\s*(\/\/|\*|\/\*)/u.test(line));
  const body = lines.join("\n");
  const counts = {};
  for (const [rule, re] of Object.entries(RULES)) counts[rule] = (body.match(re) || []).length;
  return counts;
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
  const lines = String(text).split("\n");
  for (let i = 0; i < lines.length && out.length < limit; i += 1) {
    const raw = lines[i];
    if (/^\s*--[\w-]+\s*:/u.test(raw) || /^\s*(\/\/|\*|\/\*)/u.test(raw)) continue;
    const line = withoutTokenFallbacks(raw);
    for (const [rule, re] of Object.entries(RULES)) {
      for (const match of line.matchAll(new RegExp(re.source, re.flags))) {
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
