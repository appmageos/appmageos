// User folders (project/docs/architecture/design/subsystems/storage/user-home-persistence.md, U1-U8).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  STANDARD_USER_DIRS, ensureUserDirectories, parseUserDirs, pointsAtHome, readUserDirectories, repairUserDirsText,
  resolveUserDirectories, standardUserDirsText
} from "../src/server/helpers/user-dirs.js";
import FileManagerRpc from "../src/server/rpc/FileManagerRpc.js";
import FileManagerService from "../src/server/services/FileManagerService.js";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../..");
const HOME = "/home/alex";
const BROKEN = `# This file is written by xdg-user-dirs-update
XDG_DESKTOP_DIR="$HOME/"
XDG_DOWNLOAD_DIR="$HOME/"
XDG_TEMPLATES_DIR="$HOME/"
XDG_PUBLICSHARE_DIR="$HOME/"
XDG_DOCUMENTS_DIR="$HOME/"
XDG_MUSIC_DIR="$HOME/"
XDG_PICTURES_DIR="$HOME/"
XDG_VIDEOS_DIR="$HOME/"
XDG_PROJECTS_DIR="$HOME/"
`;

test("U1: the image's skel user-dirs.dirs names every standard folder and never points at home", async () => {
  const text = await fs.readFile(path.join(repo, "mkosi.extra/etc/skel/.config/user-dirs.dirs"), "utf8");
  const values = parseUserDirs(text);
  for (const entry of STANDARD_USER_DIRS) {
    assert.equal(values.get(entry.xdg), `$HOME/${entry.name}`, entry.xdg);
    assert.equal(pointsAtHome(values.get(entry.xdg), HOME), false);
  }
  assert.equal(values.has("XDG_PROJECTS_DIR"), false, "U1: no Projects folder in the OS");
  assert.deepEqual(parseUserDirs(standardUserDirsText()), values, "the server writes the same file a new account gets");
  for (const entry of STANDARD_USER_DIRS) {
    assert.ok((await fs.stat(path.join(repo, "mkosi.extra/etc/skel", entry.name))).isDirectory(), `skel has ${entry.name}`);
  }
  assert.equal((await fs.readFile(path.join(repo, "mkosi.extra/etc/skel/.config/user-dirs.locale"), "utf8")).trim(), "C");
});

test("U4: only entries pointing at home are repaired; customised values and other lines are kept", () => {
  const text = BROKEN
    .replace('XDG_MUSIC_DIR="$HOME/"', 'XDG_MUSIC_DIR="/mnt/media/Music"')
    .replace('XDG_PICTURES_DIR="$HOME/"', 'XDG_PICTURES_DIR="$HOME/Fotos"')
    .replace('XDG_VIDEOS_DIR="$HOME/"', 'XDG_VIDEOS_DIR="/home/alex"')
    .replace('XDG_DESKTOP_DIR="$HOME/"', 'XDG_DESKTOP_DIR="$HOME"');
  const { text: repaired, changes } = repairUserDirsText(text, HOME);
  const values = parseUserDirs(repaired);
  assert.equal(values.get("XDG_MUSIC_DIR"), "/mnt/media/Music", "customised absolute value kept");
  assert.equal(values.get("XDG_PICTURES_DIR"), "$HOME/Fotos", "customised home-relative value kept");
  assert.equal(values.get("XDG_VIDEOS_DIR"), "$HOME/Videos", "absolute home repaired");
  assert.equal(values.get("XDG_DESKTOP_DIR"), "$HOME/Desktop", "$HOME without slash repaired");
  assert.equal(values.get("XDG_DOWNLOAD_DIR"), "$HOME/Downloads");
  assert.equal(values.get("XDG_PROJECTS_DIR"), "$HOME/", "a non-standard entry is never touched");
  assert.ok(repaired.startsWith("# This file is written by xdg-user-dirs-update\n"), "comments kept");
  assert.deepEqual(changes.map(change => change.key).sort(), ["XDG_DESKTOP_DIR", "XDG_DOCUMENTS_DIR", "XDG_DOWNLOAD_DIR", "XDG_PUBLICSHARE_DIR", "XDG_TEMPLATES_DIR", "XDG_VIDEOS_DIR"]);
  const again = repairUserDirsText(repaired, HOME);
  assert.equal(again.text, repaired, "idempotent");
  assert.deepEqual(again.changes, []);
});

test("U4: missing standard entries are added, a missing file gets the standard file", () => {
  const { text, changes } = repairUserDirsText('XDG_PICTURES_DIR="$HOME/Fotos"\n', HOME);
  assert.equal(parseUserDirs(text).get("XDG_PICTURES_DIR"), "$HOME/Fotos");
  assert.equal(parseUserDirs(text).get("XDG_DOWNLOAD_DIR"), "$HOME/Downloads");
  assert.equal(changes.length, STANDARD_USER_DIRS.length - 1);
  assert.equal(repairUserDirsText(null, HOME).text, standardUserDirsText());
});

test("U2: the resolver follows customised values and never returns bare home", () => {
  const dirs = resolveUserDirectories(HOME, BROKEN.replace('XDG_PICTURES_DIR="$HOME/"', 'XDG_PICTURES_DIR="$HOME/My\\ Fotos"').replace('XDG_MUSIC_DIR="$HOME/"', 'XDG_MUSIC_DIR="/"'));
  assert.equal(dirs.home, HOME);
  assert.equal(dirs.pictures, "/home/alex/My Fotos", "shell-escaped value decoded");
  assert.equal(dirs.music, "/home/alex/Music", "a value above home falls back to the standard name");
  assert.equal(dirs.downloads, "/home/alex/Downloads");
  assert.equal(dirs.videos, "/home/alex/Videos");
  assert.equal(dirs.trash, "/home/alex/.local/share/Trash/files");
  for (const entry of STANDARD_USER_DIRS) assert.notEqual(dirs[entry.key], HOME);
  assert.equal(resolveUserDirectories(HOME, 'XDG_DOCUMENTS_DIR="relative/path"\n').documents, "/home/alex/Documents", "an unsupported form falls back");
});

test("U3/U4: session-start repair creates folders, rewrites only home entries, moves and deletes nothing", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "userdirs-"));
  try {
    await fs.mkdir(path.join(home, ".config"), { recursive: true });
    const file = path.join(home, ".config/user-dirs.dirs");
    await fs.writeFile(file, BROKEN.replace('XDG_MUSIC_DIR="$HOME/"', 'XDG_MUSIC_DIR="$HOME/Songs"'));
    await fs.chmod(file, 0o644);
    await fs.writeFile(path.join(home, "Photo-1.jpg"), "keep");
    const logs = [];
    const log = { info: (message, data) => logs.push({ message, data }), warn: (message, data) => logs.push({ message, data }) };
    const first = await ensureUserDirectories(home, { log });
    assert.equal(first.changes.length, 7);
    for (const name of ["Desktop", "Downloads", "Templates", "Public", "Documents", "Songs", "Pictures", "Videos"]) {
      assert.ok((await fs.stat(path.join(home, name))).isDirectory(), name);
    }
    assert.equal(await fs.stat(path.join(home, "Music")).catch(() => null), null, "the English name is not made when the person renamed it");
    assert.equal(await fs.readFile(path.join(home, "Photo-1.jpg"), "utf8"), "keep", "files in home stay where they are");
    assert.equal(parseUserDirs(await fs.readFile(file, "utf8")).get("XDG_MUSIC_DIR"), "$HOME/Songs");
    assert.equal((await fs.stat(file)).mode & 0o777, 0o644, "the file keeps its mode");
    assert.ok(logs.some(entry => /Repaired/u.test(entry.message) && entry.data.changes.length === 7), "the change is logged");
    const dirs = await readUserDirectories(home);
    assert.equal(dirs.pictures, path.join(home, "Pictures"));
    assert.equal(dirs.music, path.join(home, "Songs"));
    const second = await ensureUserDirectories(home, { log });
    assert.deepEqual([second.changes, second.created], [[], []], "idempotent");
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test("U2: getUserDirectories over RPC re-reads a changed file (FileManagerRpc uses the one resolver)", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "userdirs-rpc-"));
  try {
    const user = { username: "alex", home };
    const service = Object.create(FileManagerService.prototype);
    const rpc = Object.create(FileManagerRpc.prototype);
    rpc.getServices = async () => ({ fileManager: service, user });
    assert.equal((await rpc.getUserDirectories()).pictures, path.join(home, "Pictures"), "no file: standard names");
    await fs.mkdir(path.join(home, ".config"));
    await fs.writeFile(path.join(home, ".config/user-dirs.dirs"), BROKEN.replace('XDG_PICTURES_DIR="$HOME/"', 'XDG_PICTURES_DIR="$HOME/Fotos"'));
    const dirs = await rpc.getUserDirectories();
    assert.equal(dirs.pictures, path.join(home, "Fotos"));
    assert.equal(dirs.downloads, path.join(home, "Downloads"), "a $HOME/ entry is never bare home");
    assert.equal(service.getUserDirectories(user).pictures, path.join(home, "Fotos"), "synchronous callers see the last read");
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test("U6: an app's file picker opens in its standard folder from the resolver when no file is open, else beside that file", async () => {
  const { OsAppShellBase } = await import("../src/client/components/app-shell/OsAppShellBase.js");
  const savedLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { value: { search: "" }, configurable: true, writable: true });
  const opened = [];
  const shell = (defaultFolder, dirs, tab = null) => Object.assign(Object.create(OsAppShellBase.prototype), {
    config: { appId: "org.appmage.TextEditor", defaultFolder }, documentTabs: tab ? [{ id: "t", ...tab }] : [], activeTabId: "t", t: value => value,
    rpc: async method => { assert.equal(method, "FileManagerRpc.getUserDirectories"); return dirs; },
    transients: { open: async request => { opened.push(request.props.path); return { closed: Promise.resolve(null) }; } }
  });
  await shell("documents", { home: "/home/alex", documents: "/home/alex/Dokumente" }).showFileSelectorDialog("save-file");
  await shell("pictures", null).showFileSelectorDialog("open-file");
  await shell(undefined, { documents: "/home/alex/Documents" }).showFileSelectorDialog("open-file");
  await shell("documents", { documents: "/home/alex/Documents" }, { path: "/srv/notes/a.txt" }).showFileSelectorDialog("save-file");
  await shell("documents", { documents: "/home/alex/Documents" }, { path: "/srv/notes.old/a.txt" }).showFileSelectorDialog("open-file");
  if (savedLocation) Object.defineProperty(globalThis, "location", savedLocation); else delete globalThis.location;
  assert.deepEqual(opened, ["/home/alex/Dokumente/", "~/", "~/", "/srv/notes/", "/srv/notes.old/"], "beside the document in front");
  for (const [file, key] of [["text-editor/src/client/components/OsTextEditorApp.js", "documents"], ["office/src/client/components/OsOfficeApp.js", "documents"], ["draw/src/client/components/OsDrawApp.js", "documents"], ["photos/src/client/components/OsPhotosApp.js", "pictures"]]) {
    assert.match(await fs.readFile(path.join(repo, "subsystems/web-runtime/apps", file), "utf8"), new RegExp(`defaultFolder: "${key}"`), file);
  }
});
