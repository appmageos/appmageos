// Finds styles in first-party client code that bypass the design tokens, so Settings (theme,
// accent, fonts, sizes, dark/light) cannot reach them: literal colours, px font sizes, literal
// font families and px corner radii. Used by ui-token-consistency.test.js (a ratchet: counts per
// file may only go down) and by the audit in
// project/docs/architecture/design/ui/ui-token-consistency.md.
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

export const APPS_ROOT = path.resolve(import.meta.dirname, "../../..");

/** Directories that are not ours to restyle (third-party code, generated assets, tests). */
const SKIP_DIRS = new Set(["node_modules", "vendor", "vendors", "tests", "test", "smoke-tests", "dist", "build", "fonts", "icons"]);
/** Files that define the tokens themselves, or third-party/generated stylesheets. */
const SKIP_FILES = new Set([
  "system-ui-server/src/client/assets/themes.css",          // the token definitions
  "system-ui-server/src/client/assets/matugen-themes.css",  // generated palettes
  "system-ui-server/src/client/assets/bootstrap-icons.css", // third-party icon font
  "system-ui-server/src/client/assets/static-site-theme.css", // OSPortal docs pages, not the desktop
]);

import { RULES, RULE_FIXES, scanText, valuesOf } from "../../src/server/creations/UiKitLint.js";
export { scanText };

async function* files(dir, rel = "") {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;
      yield* files(path.join(dir, entry.name), path.join(rel, entry.name));
    } else if (/\.(css|js)$/u.test(entry.name) && !/\.(min|transpiled|generated)\./u.test(entry.name) && !entry.name.endsWith(".generated.js")) {
      yield path.join(rel, entry.name);
    }
  }
}

const read = async name => JSON.parse(await readFile(new URL(`../fixtures/${name}`, import.meta.url), "utf8")).files;
/** What may stay per file and rule: old places to clean up, a number that only goes down. */
export const LIMITS = await read("ui-token-baseline.json");
/** Values that are right as they are (documents, pictures, pages without a theme), each file with its reason. */
export const FIXED = await read("ui-fixed-styles.json");

/** Every first-party client style source: <app>/src/client/** and <app>/assets/*.css, as [file, text]. */
export async function* sources(root = APPS_ROOT) {
  for (const app of await readdir(root, { withFileTypes: true })) {
    if (!app.isDirectory() || app.name === "node_modules") continue;
    for (const sub of ["src/client", "assets"]) {
      const dir = path.join(root, app.name, sub);
      try {
        for await (const rel of files(dir)) {
          const file = `${app.name}/${sub}/${rel}`.split(path.sep).join("/");
          if (!SKIP_FILES.has(file)) yield [file, await readFile(path.join(dir, rel), "utf8")];
        }
      } catch (error) { if (error.code !== "ENOENT") throw error; }
    }
  }
}

/** Counts per file and rule, without the values that are fixed for a reason. */
export async function scanApps(root = APPS_ROOT) {
  const result = {};
  for await (const [file, text] of sources(root)) {
    const values = valuesOf(text), fixed = new Set(FIXED[file]?.values);
    const counts = Object.fromEntries(Object.entries(values).map(([rule, found]) => [rule, found.filter(value => !fixed.has(value)).length]));
    if (Object.values(counts).some(Boolean)) result[file] = counts;
  }
  return result;
}

/** One line per file and rule with more written-out values than it may have. */
export function overLimits(scan) {
  return Object.entries(scan).flatMap(([file, counts]) => Object.keys(RULES)
    .filter(rule => counts[rule] > (LIMITS[file]?.[rule] || 0))
    .map(rule => `${file}: ${counts[rule]} (may have ${LIMITS[file]?.[rule] || 0}) of ${RULE_FIXES[rule]}`));
}

/** Totals per app and rule. */
export function summarize(scan) {
  const byApp = {};
  for (const [file, counts] of Object.entries(scan)) {
    const app = file.split("/")[0];
    byApp[app] ||= { fontSize: 0, fontFamily: 0, color: 0, radius: 0, shadow: 0, motion: 0 };
    for (const [k, v] of Object.entries(counts)) byApp[app][k] += v;
  }
  return byApp;
}
