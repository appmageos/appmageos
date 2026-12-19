// User folders U7 (project/docs/architecture/design/subsystems/storage/user-home-persistence.md): every first-party app
// finds the person's standard folders (Desktop, Documents, Downloads, Music, Pictures, Videos, Templates, Public) through
// the ONE resolver (src/server/helpers/user-dirs.js; FileManagerRpc.getUserDirectories / getPickerPlaces on the client).
// Building such a path by hand ("~/Pictures", path.join(home, "Pictures"), `${home}/Videos`) ignores a folder the person
// renamed in ~/.config/user-dirs.dirs. This check fails on a new one. Each remaining exception is listed with its reason.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const appsRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const NAMES = "Desktop|Documents|Downloads|Music|Pictures|Videos|Templates|Public";
const PATTERNS = [
  new RegExp(`\\bjoin\\(.*["'\`](${NAMES})["'\`]`, "u"),          // path.join(home, "Pictures")
  new RegExp(`\\}/(${NAMES})\\b`, "u"),                               // `${home}/Videos`
  new RegExp(`["'\`]~/(${NAMES})(/[^"'\`\\s]*)?["'\`]`, "u"),          // "~/Pictures" or "~/Pictures/Camera" as a value
  new RegExp(`["'\`](${NAMES})/[A-Z][A-Za-z]+["'\`]`, "u")            // "Pictures/Screenshots" (home-relative)
];
// Metadata for people and agents (examples, placeholders, permission-profile test strings) names a typical path; it is
// not where an app reads or saves.
const METADATA_LINE = /\bexamples?\s*:|\bplaceholder\b|\bnot_match\b|\bmatch\s*:|\bintents\s*:/u;

/** file (relative to apps/) -> why it may still name a standard folder. Shrink this list; never grow it without a reason. */
const ALLOWED = new Map([
  ["system-ui-server/src/server/helpers/capture-files.js", "capture settings defaults are home-relative names (\"Pictures/Screenshots\"); captureFolder() maps the first part through the resolver"],
  ["system-ui-server/src/client/components/file-manager/FileSelectorDialog.js", "fallback places only when FileManagerRpc.getPickerPlaces (the resolver) failed"],
  ["files/src/client/components/FileSidebar.js", "fallback only when a key is missing from FileManagerRpc.getUserDirectories"],
  ["files/src/client/components/FileBrowser.js", "cloud-sync badge for the folders the sync rules name (Settings StorageDataUi); follow-up task"],
  ["desktop-shell/src/client/components/desktop/OsDesktopCanvas.js", "desktop icons read ~/Desktop; follow-up task to take the resolver's desktop folder"],
  ["desktop-shell/src/client/components/overlays/CloudSyncOverlay.js", "opens Files at Documents after a cloud-sync prompt; follow-up task"],
  ["studio/src/server/services/StudioService.js", "Studio library ~/Videos/Studio; Studio is owned by another agent, follow-up task"],
  ["system-ui-server/src/server/ai/web/AgentWebTools.js", "the Assistant's own sandbox workspace Downloads, not the person's"],
  ["app-center/src/client/StoreViews.js", "start folder of the screenshot picker; follow-up task"],
  ["settings/src/client/components/panels/SecurityPanel.js", "fallback only when FileManagerRpc.getUserDirectories returned no downloads folder"],
  ["system-ui-server/src/server/creations/StoreListing.js", "hint text telling an agent what a screenshot path looks like"],
  ["system-ui-server/src/server/ai/workflows/WorkflowValidator.js", "example workflow shown to the Assistant"],
  ["system-ui-server/src/server/ai/commands/cli/projects.js", "example argument values in the CLI spec (multi-line examples block)"],
  ["system-ui-server/src/server/ai/commands/cli/studio.js", "example argument values in the CLI spec (multi-line examples block)"],
]);

async function* sourceFiles(dir) {
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (["node_modules", "tests", "vendor", "dist", ".runtime", "smoke-tests"].includes(entry.name)) continue;
      yield* sourceFiles(full);
    } else if (/\.(m?js)$/u.test(entry.name) && !/\.(transpiled|generated)\./u.test(entry.name) && !entry.name.includes(".generated.")) {
      yield full;
    }
  }
}

test("U7: no first-party app builds a standard-folder path by hand outside the resolver", async () => {
  const offenders = [];
  const allowedHits = new Set();
  for (const app of await fs.readdir(appsRoot)) {
    const src = path.join(appsRoot, app, "src");
    if (!(await fs.stat(src).catch(() => null))?.isDirectory()) continue;
    for await (const file of sourceFiles(src)) {
      const rel = path.relative(appsRoot, file);
      const lines = (await fs.readFile(file, "utf8")).split("\n");
      lines.forEach((line, index) => {
        const trimmed = line.trim();
        if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*") || METADATA_LINE.test(line)) return;
        if (!PATTERNS.some(pattern => pattern.test(line))) return;
        if (ALLOWED.has(rel)) { allowedHits.add(rel); return; }
        offenders.push(`${rel}:${index + 1}: ${trimmed.slice(0, 140)}`);
      });
    }
  }
  assert.deepEqual(offenders, [], `Resolve standard folders through FileManagerRpc.getUserDirectories / helpers/user-dirs.js:\n${offenders.join("\n")}`);
  const stale = [...ALLOWED.keys()].filter(rel => !allowedHits.has(rel));
  assert.deepEqual(stale, [], "an allow-list entry no longer needed must be removed");
});
