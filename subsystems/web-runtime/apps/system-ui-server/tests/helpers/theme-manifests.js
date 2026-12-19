// Every theme manifest in the repo, for tests that check all themes: the five bundled ones
// (defaults/themes/<id>/theme.json) and the App Store ones (defaults/themes-store/<id>/theme.json).
// Themes spec §3: project/docs/architecture/specs/themes.md.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const DEFAULTS = path.resolve(import.meta.dirname, "..", "..", "src", "server", "defaults");
export const BUNDLED_THEMES = path.join(DEFAULTS, "themes");
export const STORE_THEMES = path.join(DEFAULTS, "themes-store");

/** The manifest file of a theme id (bundled first, then Store). */
export function themeManifestPath(id) {
  const bundled = path.join(BUNDLED_THEMES, id, "theme.json");
  return existsSync(bundled) ? bundled : path.join(STORE_THEMES, id, "theme.json");
}

/** One theme's manifest object. */
export function themeManifest(id) {
  return JSON.parse(readFileSync(themeManifestPath(id), "utf8"));
}

/** Every manifest: [{ id, file, theme, bundled }], bundled first. */
export function allThemeManifests({ store = true } = {}) {
  const out = [];
  for (const [root, bundled] of [[BUNDLED_THEMES, true], ...(store ? [[STORE_THEMES, false]] : [])]) {
    for (const id of readdirSync(root).sort()) {
      const file = path.join(root, id, "theme.json");
      if (existsSync(file)) out.push({ id, file, theme: JSON.parse(readFileSync(file, "utf8")), bundled });
    }
  }
  return out;
}
