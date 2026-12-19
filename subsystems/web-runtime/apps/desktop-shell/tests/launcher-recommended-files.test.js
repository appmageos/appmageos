// A Windows-like Start menu recommends the files opened most recently. The section is
// shown only when the style asks (data-launcher-recommended), each file opens on Enter or a click
// and shows in Quick Look on Space, stepping through the other recommended files.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { OsAppLauncher } from "../src/client/components/overlays/OsAppLauncher.js";

const source = fs.readFileSync(new URL("../src/client/components/overlays/OsAppLauncher.js", import.meta.url), "utf8");
const body = (name) => {
  const at = source.indexOf(`\n  ${name}(`);
  assert.ok(at >= 0, `${name} exists`);
  return source.slice(at, source.indexOf("\n  }\n", at));
};

test("the section is gated on the style's launcher.recommended and reads one source", () => {
  const sections = body("async renderSections");
  assert.match(sections, /flags\.launcherRecommended === "true" \? await this\.loadRecommendedFiles\(\)/u);
  assert.match(body("async loadRecommendedFiles"), /LauncherRpc\.getRecentFiles/u);
});

test("Enter opens the file; Space shows Quick Look over the recommended list", () => {
  const render = body("renderRecommended");
  assert.match(render, /event\.key === "Enter"[\s\S]{0,120}this\.openPath\(file\.path\)/u);
  assert.match(render, /event\.key === " "[\s\S]{0,200}this\.quickLook\(\{ id: `path:\$\{file\.path\}` \}, this\.recommendedQuickLookItems\(\)\)/u);
  assert.match(render, /event\.stopPropagation\(\)/u, "the launcher's own Enter/Space handling must not run as well");
  assert.match(body("async quickLook"), /files = this\.quickLookItems\(\)/u, "Quick Look takes the list it steps through");
});

test("the menu opens, previews, shows the folder and removes from the list", () => {
  const menu = body("openFileMenu");
  for (const label of ["Open", "Quick Look", "Open file location", "Remove from list"]) assert.match(menu, new RegExp(`label: "${label}"`, "u"));
  assert.match(menu, /LauncherRpc\.removeRecentFile/u);
});

test("Quick Look items carry the file paths, in order", () => {
  const launcher = Object.create(OsAppLauncher.prototype);
  launcher.recommendedFiles = [{ path: "/h/a.pdf", name: "a.pdf" }, { path: "/h/b.png", name: "b.png" }];
  assert.deepEqual(launcher.recommendedQuickLookItems(), [
    { id: "path:/h/a.pdf", path: "/h/a.pdf", name: "a.pdf", isDir: false },
    { id: "path:/h/b.png", path: "/h/b.png", name: "b.png", isDir: false },
  ]);
});

test("Quick Look on a recommended file opens the stacked surface at that file", async () => {
  const launcher = Object.create(OsAppLauncher.prototype);
  launcher.recommendedFiles = [{ path: "/h/a.pdf", name: "a.pdf" }, { path: "/h/b.png", name: "b.png" }];
  launcher.omniResults = [];
  const calls = [];
  launcher.rpc = async (method, params) => { calls.push([method, params]); return { ok: true }; };
  await launcher.quickLook({ id: "path:/h/b.png" }, launcher.recommendedQuickLookItems());
  assert.equal(calls[0][0], "DesktopWindowRpc.openTransientSurface");
  assert.equal(calls[0][1].component, "quick_look");
  assert.equal(calls[0][1].lane, "stacked");
  assert.equal(calls[0][1].props.index, 1);
  assert.deepEqual(calls[0][1].props.items.map((i) => i.path), ["/h/a.pdf", "/h/b.png"]);
});

test("times read in the person's language; icons follow the file type", () => {
  const now = Date.parse("2026-12-06T12:00:00Z");
  assert.equal(OsAppLauncher.relativeTime("2026-12-06T09:00:00Z", "en", now), "3 hours ago");
  assert.equal(OsAppLauncher.relativeTime("2026-12-05T10:00:00Z", "es", now), "ayer");
  assert.equal(OsAppLauncher.relativeTime("2026-12-06T11:59:40Z", "en", now, "Just now"), "Just now");
  assert.equal(OsAppLauncher.relativeTime("", "en", now), "");
  assert.match(OsAppLauncher.fileIcon("Report.PDF"), /bi-file-earmark-pdf-fill/u);
  assert.match(OsAppLauncher.fileIcon("noext"), /bi-file-earmark-fill/u);
});
