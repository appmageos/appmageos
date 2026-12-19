#!/usr/bin/env node
// Makes the small pictures the bundled themes ship for pickers (themes spec §3.1):
// <theme>/thumbs/<name>.webp + thumbs/index.json, from each picture the theme's manifest names.
// Usage: node scripts/theme-thumbnails.mjs [--check]   (just theme-thumbs [--check])
// --check makes nothing and exits 1 when a picture has no fresh thumbnail.
// Needs ffmpeg with libwebp. Idempotent: a picture whose sha256 is unchanged is skipped.
import path from "node:path";
import { BUNDLED_THEMES_DIR, themeFiles, themeFolders } from "../subsystems/web-runtime/apps/system-ui-server/src/server/helpers/theme-files.js";
import { syncShippedThumbs } from "../subsystems/web-runtime/apps/system-ui-server/src/server/helpers/theme-thumbnails.js";

const check = process.argv.includes("--check");
const root = path.relative(process.cwd(), BUNDLED_THEMES_DIR) || BUNDLED_THEMES_DIR;
let failed = false;
for (const { dir, theme } of await themeFolders(BUNDLED_THEMES_DIR)) {
  const rels = themeFiles(theme).filter((f) => f.kind === "picture").map((f) => f.rel);
  if (!rels.length) continue;
  const problems = await syncShippedThumbs(dir, rels, { check });
  for (const problem of problems) process.stderr.write(`${theme.id}: ${problem}\n`);
  failed ||= problems.length > 0;
  process.stdout.write(`${theme.id}: ${rels.length} pictures ${problems.length ? "NOT OK" : check ? "ok" : "done"}\n`);
}
if (failed) process.exit(1);
if (!check) process.stdout.write(`git add the new files under ${root}/*/thumbs/\n`);
