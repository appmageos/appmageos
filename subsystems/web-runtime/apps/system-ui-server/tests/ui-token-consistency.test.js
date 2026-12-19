// Settings (theme, accent, fonts, font sizes, dark/light) reach every surface only through the
// design tokens. A px font size, a literal font family, colour, corner radius, shadow or
// transition duration in an app's styles is a place a setting or theme cannot reach. See
// project/docs/architecture/design/ui/ui-token-consistency.md.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { scanApps, scanText } from "./helpers/ui-token-scan.js";

const baseline = JSON.parse(await readFile(new URL("./fixtures/ui-token-baseline.json", import.meta.url), "utf8")).files;

/** Literal sizes and families that are right as they are. */
const ALLOWED = {
  // The print document is paper: a fixed body font and size, on purpose.
  "system-ui-server/src/client/components/app-shell/OsAppShellBase.js": { fontFamily: 1 },
};

const scan = await scanApps();

test("the scanner sees literals and ignores token fallbacks and token definitions", () => {
  assert.deepEqual(scanText(".a { font-size: 13px; color: #334155; border-radius: 8px; font-family: Inter, sans-serif; }"),
    { fontSize: 1, fontFamily: 1, color: 1, radius: 1, shadow: 0, motion: 0 });
  assert.deepEqual(scanText(".a { box-shadow: 0 2px 8px var(--os-shadow-color); transition: opacity .2s ease 0s; }"),
    { fontSize: 0, fontFamily: 0, color: 0, radius: 0, shadow: 1, motion: 1 });
  assert.deepEqual(scanText(".a { box-shadow: var(--os-shadow-sm); transition: opacity var(--os-motion-duration-fast) 0s; } .b { box-shadow: none; }"),
    { fontSize: 0, fontFamily: 0, color: 0, radius: 0, shadow: 0, motion: 0 });
  assert.deepEqual(scanText(".a { font-size: var(--os-text-sm); color: var(--os-text-primary, #0f172a); border-radius: var(--os-radius-sm); font-family: var(--app-font-ui); }"),
    { fontSize: 0, fontFamily: 0, color: 0, radius: 0, shadow: 0, motion: 0 });
  assert.deepEqual(scanText("  --os-accent-default: #4f8cff;\nel.style.fontSize = \"12px\";"), { fontSize: 1, fontFamily: 0, color: 0, radius: 0, shadow: 0, motion: 0 });
});

test("text in the shell and apps is sized by the type scale and set in the font settings", () => {
  const offenders = [];
  for (const [file, counts] of Object.entries(scan)) {
    for (const rule of ["fontSize", "fontFamily"]) {
      if (counts[rule] > (ALLOWED[file]?.[rule] || 0)) offenders.push(`${file}: ${counts[rule]} ${rule === "fontSize" ? "px font size(s): use var(--os-text-*)" : "literal font famil(y/ies): use var(--app-font-ui|content|terminal)"}`);
    }
  }
  assert.deepEqual(offenders, []);
});

test("literal colours, radii, shadows and durations in app styles only go down", () => {
  const grew = [];
  for (const [file, counts] of Object.entries(scan)) {
    const was = { color: 0, radius: 0, shadow: 0, motion: 0, ...baseline[file] };
    for (const rule of ["color", "radius", "shadow", "motion"]) {
      if (counts[rule] > was[rule]) grew.push(`${file}: ${rule} ${was[rule]} -> ${counts[rule]} (use --os-* tokens: --os-accent, --os-text-*, --os-surface-*, --os-danger/success/warning, --os-on-color, --os-shadow-*, --os-motion-*, --os-radius-*)`);
    }
  }
  assert.deepEqual(grew, []);
});
