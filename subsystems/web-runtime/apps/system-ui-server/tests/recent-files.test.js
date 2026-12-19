// One list of recently opened files for the Start menu's Recommended section: the
// freedesktop recently-used.xbel (shared with GTK apps), permission-aware, and off with
// Settings > File search > Recent files.
import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { themeUxDom, resolveThemeUx } from "../src/client/core/ThemeUx.js";
import { themeManifest } from "./helpers/theme-manifests.js";

const GTK_XBEL = (entries) => `<?xml version="1.0" encoding="UTF-8"?>
<xbel version="1.0"
      xmlns:bookmark="http://www.freedesktop.org/standards/desktop-bookmarks"
      xmlns:mime="http://www.freedesktop.org/standards/shared-mime-info"
>
  <bookmark href="spice+unix:///run/user/1000/spice.sock" added="2026-01-01T00:00:00Z" modified="2026-01-01T00:00:00Z" visited="2026-01-01T00:00:00Z">
    <info><metadata owner="http://freedesktop.org"><mime:mime-type type="application/x-spice"/></metadata></info>
  </bookmark>
${entries.map(([p, when, app = "org.gnome.TextEditor"]) => `  <bookmark href="${pathToFileURL(p).href}" added="${when}" modified="${when}" visited="${when}">
    <info>
      <metadata owner="http://freedesktop.org">
        <mime:mime-type type="text/plain"/>
        <bookmark:applications>
          <bookmark:application name="${app}" exec="&apos;gnome-text-editor %U&apos;" modified="${when}" count="1"/>
        </bookmark:applications>
      </metadata>
    </info>
  </bookmark>
`).join("")}</xbel>
`;

async function fixture({ recentFiles = true, excludedFolders = ["~/Private"] } = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), "recent-files-"));
  const files = {};
  for (const rel of ["Documents/report.pdf", "Documents/notes.txt", "Pictures/cat.png", ".config/app/state.txt", "Documents/.secret-plan.txt",
    ".ssh/id_ed25519", "Documents/id_rsa", "Documents/server.pem", "Documents/.env", "Private/diary.txt", "Documents/vault.kdbx"]) {
    const full = path.join(home, rel);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, "x");
    files[rel] = full;
  }
  await mkdir(path.join(home, "Folder"), { recursive: true });
  const settings = { recentFiles };
  const { default: RecentFilesService } = await import("../src/server/services/RecentFilesService.js");
  const appServer = {
    getService: async (name) => ({
      FileIndexService: { home: async () => home, settings: async () => ({ excludedFolders }) },
      OSConfigurationService: { getSettings: async (group) => (group === "file-index" ? { ...settings } : {}) },
    })[name],
  };
  const xbel = path.join(home, ".local/share/recently-used.xbel");
  const service = new RecentFilesService(appServer, { filePath: xbel });
  return { home, files, service, settings, xbel, cleanup: () => rm(home, { recursive: true, force: true }) };
}

test("lists files from the shared recently-used list, newest first, with GTK apps' entries", async () => {
  const f = await fixture();
  try {
    await mkdir(path.dirname(f.xbel), { recursive: true });
    await writeFile(f.xbel, GTK_XBEL([
      [f.files["Documents/notes.txt"], "2026-12-01T10:00:00Z"],
      [f.files["Documents/report.pdf"], "2026-12-03T10:00:00Z", "Document Viewer"],
      [path.join(f.home, "Documents/gone.txt"), "2026-12-05T10:00:00Z"],
    ]));
    const { enabled, files } = await f.service.list();
    assert.equal(enabled, true);
    assert.deepEqual(files.map((x) => x.name), ["report.pdf", "notes.txt"], "newest first; a deleted file is left out");
    assert.equal(files[0].folder, "~/Documents");
    assert.equal(files[0].app, "Document Viewer");
  } finally { await f.cleanup(); }
});

test("never lists hidden, credential or excluded-folder files, folders, or anything outside home", async () => {
  const f = await fixture();
  try {
    await mkdir(path.dirname(f.xbel), { recursive: true });
    const never = [".config/app/state.txt", "Documents/.secret-plan.txt", ".ssh/id_ed25519", "Documents/id_rsa", "Documents/server.pem", "Documents/.env", "Private/diary.txt", "Documents/vault.kdbx"];
    await writeFile(f.xbel, GTK_XBEL([
      ...never.map((rel, i) => [f.files[rel], `2026-12-0${(i % 8) + 1}T12:00:00Z`]),
      [path.join(f.home, "Folder"), "2026-12-09T12:00:00Z"],
      ["/etc/hostname", "2026-12-09T12:00:00Z"],
      [f.files["Pictures/cat.png"], "2026-11-01T12:00:00Z"],
    ]));
    const { files } = await f.service.list();
    assert.deepEqual(files.map((x) => x.name), ["cat.png"]);
  } finally { await f.cleanup(); }
});

test("a file the OS opens is added (and moved to the top when opened again); GTK entries are kept", async () => {
  const f = await fixture();
  try {
    await mkdir(path.dirname(f.xbel), { recursive: true });
    await writeFile(f.xbel, GTK_XBEL([[f.files["Documents/notes.txt"], "2026-12-01T10:00:00Z"]]));
    assert.equal(await f.service.record(f.files["Pictures/cat.png"], { app: "Photos" }), true);
    assert.deepEqual((await f.service.list()).files.map((x) => x.name), ["cat.png", "notes.txt"]);
    await f.service.record(f.files["Documents/notes.txt"], { app: "Text Editor" });
    assert.deepEqual((await f.service.list()).files.map((x) => x.name), ["notes.txt", "cat.png"]);
    const text = await readFile(f.xbel, "utf8");
    assert.equal(text.match(/notes\.txt/gu).length, 1, "opened again: the entry moves, it is not duplicated");
    assert.match(text, /spice\+unix:/u, "other apps' non-file entries stay");
    assert.match(text, /gnome-text-editor/u, "other apps' own data stays");
    assert.equal(await f.service.record(f.files[".ssh/id_ed25519"]), false, "a key file is never added");
    assert.equal(await f.service.record(path.join(f.home, "Folder")), false, "a folder is not a recent file");
  } finally { await f.cleanup(); }
});

test("a new list is a valid xbel file other apps can read", async () => {
  const f = await fixture();
  try {
    await f.service.record(f.files["Documents/report.pdf"], { app: "Office & <Docs>" });
    const text = await readFile(f.xbel, "utf8");
    assert.match(text, /^<\?xml version="1\.0" encoding="UTF-8"\?>\n<xbel version="1\.0"/u);
    assert.match(text, /<bookmark href="file:\/\/\/[^"]+report\.pdf" added="[^"]+" modified="[^"]+" visited="[^"]+">/u);
    assert.match(text, /name="Office &amp; &lt;Docs&gt;"/u);
    assert.match(text, /<\/xbel>\n$/u);
  } finally { await f.cleanup(); }
});

test("Recent files off: nothing is added and nothing is shown", async () => {
  const f = await fixture({ recentFiles: false });
  try {
    await mkdir(path.dirname(f.xbel), { recursive: true });
    await writeFile(f.xbel, GTK_XBEL([[f.files["Documents/notes.txt"], "2026-12-01T10:00:00Z"]]));
    assert.deepEqual(await f.service.list(), { enabled: false, files: [] });
    assert.equal(await f.service.record(f.files["Pictures/cat.png"]), false);
    assert.doesNotMatch(await readFile(f.xbel, "utf8"), /cat\.png/u);
  } finally { await f.cleanup(); }
});

test("remove takes one file off the list; clear forgets every file but keeps other entries", async () => {
  const f = await fixture();
  try {
    await mkdir(path.dirname(f.xbel), { recursive: true });
    await writeFile(f.xbel, GTK_XBEL([[f.files["Documents/notes.txt"], "2026-12-01T10:00:00Z"], [f.files["Pictures/cat.png"], "2026-12-02T10:00:00Z"]]));
    await f.service.remove(f.files["Pictures/cat.png"]);
    assert.deepEqual((await f.service.list()).files.map((x) => x.name), ["notes.txt"]);
    await f.service.clear();
    assert.deepEqual((await f.service.list()).files, []);
    const text = await readFile(f.xbel, "utf8");
    assert.match(text, /spice\+unix:/u);
    assert.match(text, /<\/xbel>/u);
    assert.equal(await readFile(f.files["Pictures/cat.png"], "utf8"), "x", "the files themselves are untouched");
  } finally { await f.cleanup(); }
});

test("LauncherRpc serves the list and its remove/clear, and tells the launcher", async () => {
  const f = await fixture();
  try {
    await f.service.record(f.files["Documents/report.pdf"]);
    const { default: LauncherRpc } = await import("../src/server/rpc/LauncherRpc.js.transpiled.mjs");
    const emitted = [];
    const rpc = Object.create(LauncherRpc.prototype);
    rpc.appServer = { getService: async (n) => (n === "RecentFilesService" ? f.service : null), io: { emit: (e) => emitted.push(e) } };
    assert.deepEqual((await rpc.getRecentFiles({})).files.map((x) => x.name), ["report.pdf"]);
    await rpc.removeRecentFile({ path: "~/Documents/report.pdf" });
    assert.deepEqual((await rpc.getRecentFiles({})).files, []);
    await rpc.clearRecentFiles();
    assert.deepEqual(emitted, ["launcher-recent-files-updated", "launcher-recent-files-updated"]);
  } finally { await f.cleanup(); }
});

test("a file opened through the OS (launchApp with a file) is recorded", async () => {
  const { default: DesktopAppRegistryService } = await import("../src/server/services/DesktopAppRegistryService.js");
  const recorded = [];
  const registry = Object.create(DesktopAppRegistryService.prototype);
  registry.appServer = {
    getService: async (name) => ({
      RecentFilesService: { record: async (p, o) => recorded.push([p, o.app]) },
      DesktopWindowService: { openTransientSurface: async () => ({ ok: true }) },
    })[name],
  };
  registry.log = { warn() {}, info() {}, error() {}, debug() {} };
  registry.getApps = async () => [{ id: "org.example.Viewer", name: "Viewer", launchMode: "transient" }];
  await registry.launchApp("org.example.Viewer", { filePath: "/home/u/Documents/a.pdf" }).catch(() => null);
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(recorded, [["/home/u/Documents/a.pdf", "Viewer"]]);
});

test("the Windows-like style asks for Recommended files; the others do not", async () => {
  const theme = async (id) => themeManifest(id);
  assert.equal(resolveThemeUx(await theme("redmond-mica")).launcher.recommended, true);
  assert.equal(themeUxDom(await theme("redmond-mica")).dataset.launcherRecommended, "true");
  for (const id of ["orion", "cupertino-silk", "yaru-ubuntu", "aero"]) assert.equal(themeUxDom(await theme(id)).dataset.launcherRecommended, "false", id);
});

test("the Recent files switch is a described setting, kept when other file search settings are saved", async () => {
  const schema = JSON.parse(await readFile(new URL("../src/server/helpers/os-config/settings-schema.json", import.meta.url), "utf8"));
  assert.equal(schema.groups["file-index"].settings.recentFiles.type, "boolean");
  const defaults = JSON.parse(await readFile(new URL("../src/server/defaults/file-index.json", import.meta.url), "utf8"));
  assert.equal(defaults.recentFiles, true);
  const { default: FileIndexService } = await import("../src/server/services/FileIndexService.js");
  const service = Object.create(FileIndexService.prototype);
  service.appServer = { getService: async () => ({ getSettings: async () => ({ recentFiles: false }) }) };
  assert.equal((await service.settings()).recentFiles, false, "adding a folder (saveSettings of settings()) must not turn history back on");
});

test("the list is the one GTK apps use (~/.local/share), not the session server's private data folder", async () => {
  const { default: RecentFilesService } = await import("../src/server/services/RecentFilesService.js");
  const service = new RecentFilesService({ getService: async (n) => (n === "FileIndexService" ? { home: async () => "/home/ana" } : null) });
  const saved = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = "/var/lib/appmage/users/1000/data";
  try { assert.equal(await service.xbelPath(), "/home/ana/.local/share/recently-used.xbel"); }
  finally { if (saved === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = saved; }
});
