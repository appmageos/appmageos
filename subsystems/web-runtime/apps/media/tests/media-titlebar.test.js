// Media: the sidebar toggle leads, the library search sits in the centre, and the Add
// menu and Scan Library trail. Each item is a workspace command (no bar-only path), the in-page
// header is gone, and the real declaration fits at 1200 and 400 px in both directions.
import test from "node:test";
import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import { MediaWorkspaceState } from "../src/client/MediaWorkspaceState.js";
import { mediaComponent } from "./helpers/media-component-fixture.js";
import { clickEveryTitlebarItem } from "../../system-ui-server/tests/helpers/titlebar-clicks.js";
import { findChrome, measureTitlebar, layoutProblems } from "../../system-ui-server/tests/helpers/titlebar-layout.js";

function media() {
  const app = mediaComponent();
  app.workspaceState = new MediaWorkspaceState();
  app.initializeCapabilities();
  app.markCapabilitiesReady();
  return app;
}

test("Media's title bar: every item runs a workspace command with input its schema accepts", async () => {
  const app = media();
  try {
    const clicks = await clickEveryTitlebarItem(app, { query: "jazz" });
    assert.deepEqual(clicks.map(c => [c.item, c.ran]), [
      ["workspace.sidebar.toggle", ["workspace.sidebar.toggle", {}]],
      ["workspace.search.set", ["workspace.search.set", "jazz"]],
      ["media.add/open-url", ["workspace.url.open", {}]],
      ["media.add/add-radio", ["workspace.radio.open", {}]],
      ["media.add/new-playlist", ["workspace.playlist.open", {}]],
      ["workspace.library.scan", ["workspace.library.scan", {}]]
    ]);
    app.workspaceState.searchQuery = "blues";
    assert.equal(app.titlebarSpec().center.value(), "blues");
  } finally { app.destroy(); }
});

test("Media's search is disabled where the view has nothing to search, by the command's own enabled()", () => {
  const app = media();
  try {
    const search = app.applicationContract.commands.get("workspace.search.set");
    app.workspaceState.activeTab = "music";
    assert.equal(search.enabled(), true);
    app.workspaceState.activeTab = "home";
    assert.equal(search.enabled(), false);
  } finally { app.destroy(); }
});

test("Media's in-page header is gone", async () => {
  await assert.rejects(access(new URL("../src/client/components/shell/MediaHeader.js", import.meta.url)));
  const view = await readFile(new URL("../src/client/components/shell/MediaWorkspaceView.js", import.meta.url), "utf8");
  assert.doesNotMatch(view, /MediaHeader|media-header/u);
  const app = await readFile(new URL("../src/client/components/OsMediaApp.js", import.meta.url), "utf8");
  assert.match(app, /titlebar: \(app\) => app\.titlebarSpec\(\)/u);
  assert.doesNotMatch(app, /\.media-header|\.media-search-input/u);
});

test("Media's title bar fits at 1200 and 400 px, in both directions", { timeout: 60_000 }, async (t) => {
  const chrome = await findChrome();
  if (!chrome) { t.skip("no headless Chrome"); return; }
  const app = media();
  try {
    app.workspaceState.activeTab = "music";
    const stills = process.env.TITLEBAR_STILLS || null;
    const ltr = await measureTitlebar(chrome, app.titlebarSpec(), { appName: "Media", stills, name: "media" });
    const rtl = await measureTitlebar(chrome, app.titlebarSpec(), { appName: "Media", widths: [400], dir: "rtl", stills, name: "media" });
    for (const [width, result] of [...Object.entries(ltr), ["400-rtl", rtl[400]]]) assert.deepEqual(layoutProblems(result, parseInt(width, 10)), [], `${width}: ${JSON.stringify(result)}`);
    assert.deepEqual(ltr[1200].steps, []);
  } finally { app.destroy(); }
});
