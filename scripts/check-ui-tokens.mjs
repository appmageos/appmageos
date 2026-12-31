#!/usr/bin/env node
// Settings and themes reach a style only through the theme's tokens. This fails when an app writes out more colours, sizes,
// fonts, corners, shadows or durations than it may. `--lower` takes the limits down to what is there now, never up.
// See project/docs/architecture/design/ui/ui-token-consistency.md.
import { readFile, writeFile } from "node:fs/promises";
import { overLimits, scanApps } from "../subsystems/web-runtime/apps/system-ui-server/tests/helpers/ui-token-scan.js";

const LIMITS_FILE = new URL("../subsystems/web-runtime/apps/system-ui-server/tests/fixtures/ui-token-baseline.json", import.meta.url);

const scan = await scanApps();
const over = overLimits(scan);
if (over.length) {
  process.stderr.write(`check-ui-tokens: ${over.length} place(s) that a theme and the settings cannot reach:\n${over.map(line => `  ${line}`).join("\n")}\nA document, a picture or a page without a theme keeps its values: name them with the reason in tests/fixtures/ui-fixed-styles.json.\n`);
  process.exitCode = 1;
} else process.stdout.write("check-ui-tokens: OK\n");

if (process.argv.includes("--lower")) {
  const limits = JSON.parse(await readFile(LIMITS_FILE, "utf8"));
  limits.files = Object.fromEntries(Object.entries(limits.files)
    .map(([file, was]) => [file, Object.fromEntries(Object.entries(was).map(([rule, count]) => [rule, Math.min(count, scan[file]?.[rule] || 0)]))])
    .filter(([, counts]) => Object.values(counts).some(Boolean)));
  await writeFile(LIMITS_FILE, `${JSON.stringify(limits, null, 1)}\n`);
}
