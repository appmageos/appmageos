// Open With associations (2026-12-17 owner test): a .log file offered "No recommended applications",
// "Always use" Text Editor for it was refused (MIME_NOT_SUPPORTED) after the file had opened, so the
// chooser stayed on screen and the next open showed it again. Types now match the apps that open
// their parent types (text/x-log -> text/plain), in one resolver used by openFile, the chooser and
// "Always use". Each assertion below fails on the code before that change.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import DesktopAppRegistryService, { BUILTIN_APPS } from "../src/server/services/DesktopAppRegistryService.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "open-with-assoc-"));
const touch = (name, body = "hello\n") => { const p = path.join(dir, name); fs.writeFileSync(p, body); return p; };

// Apps a real session lists: every built-in app plus desktop entries that open no files at all.
const NATIVE = [
  { id: "org.appmage.AppCenter.native", name: "App Center", mimeTypes: [], rawCommand: "appcenter" },
  { id: "org.appmage.Assistant.native", name: "Assistant", mimeTypes: [], rawCommand: "assistant" },
  { id: "org.gnome.Settings", name: "Settings", mimeTypes: [], rawCommand: "gnome-control-center" },
  { id: "vim", name: "Vim", mimeTypes: ["text/plain"], rawCommand: "vim %F" }
];

function service(saved = {}) {
  const svc = Object.create(DesktopAppRegistryService.prototype);
  const store = { "desktop.associations": { ...saved } };
  svc.apps = [...BUILTIN_APPS.map((app) => ({ ...app })), ...NATIVE];
  svc.hasInventory = true;
  svc.configuration = {
    getSettings: async (name) => structuredClone(store[name] || {}),
    saveSettings: async (name, value) => { store[name] = structuredClone(value); }
  };
  svc.appServer = { getService: async () => ({ findArchiveSegment: async () => null }) };
  Object.defineProperty(svc, "log", { value: { info() {}, warn() {}, error() {} } });
  svc.store = store;
  return svc;
}

const EXPECTED = [
  ["shell-desktop.log", "org.appmage.TextEditor"],
  ["notes.txt", "org.appmage.TextEditor"],
  ["README.md", "org.appmage.TextEditor"],
  ["config.json", "org.appmage.TextEditor"],
  ["data.xml", "org.appmage.TextEditor"],
  ["compose.yaml", "org.appmage.TextEditor"],
  ["ci.yml", "org.appmage.TextEditor"],
  ["Cargo.toml", "org.appmage.TextEditor"],
  ["install.sh", "org.appmage.TextEditor"],
  ["app.conf", "org.appmage.TextEditor"],
  ["settings.ini", "org.appmage.TextEditor"],
  ["main.py", "org.appmage.TextEditor"],
  ["lib.rs", "org.appmage.TextEditor"],
  ["main.c", "org.appmage.TextEditor"],
  ["Main.java", "org.appmage.TextEditor"],
  ["index.js", "org.appmage.TextEditor"],
  ["query.sql", "org.appmage.TextEditor"],
  ["org.example.desktop", "org.appmage.TextEditor"],
  ["sshd.service", "org.appmage.TextEditor"],
  ["fix.patch", "org.appmage.TextEditor"],
  ["events.jsonl", "org.appmage.TextEditor"],
  ["page.html", "org.appmage.Browser"],
  ["table.csv", "org.appmage.Office"],
  ["photo.jpg", "org.appmage.Photos"],
  ["logo.svg", "org.appmage.Photos"],
  ["song.mp3", "org.appmage.Media"],
  ["clip.mkv", "org.appmage.Media"],
  ["paper.pdf", "org.appmage.Office"],
  ["report.docx", "org.appmage.Office"],
  ["bundle.zip", "org.appmage.Files"],
  ["sketch.excalidraw", "org.appmage.Draw"]
];

test("each file type opens in the expected app by default", async () => {
  const svc = service();
  const wrong = [];
  for (const [name, expected] of EXPECTED) {
    const result = await svc.getAssociationsForFile(touch(name));
    if (result.defaultAppId !== expected) wrong.push(`${name} (${result.mimeType}): ${result.defaultAppId} != ${expected}`);
  }
  assert.deepEqual(wrong, []);
});

test("a text file never recommends App Center, the Assistant or apps that open no files", async () => {
  const svc = service();
  for (const name of ["shell-desktop.log", "compose.yaml", "sshd.service"]) {
    const result = await svc.getAssociationsForFile(touch(name));
    const ids = result.apps.map((app) => app.id);
    assert.equal(ids[0], "org.appmage.TextEditor", name);
    assert.ok(ids.includes("vim"), `${name}: a native text/plain editor is offered too`);
    for (const id of ["org.appmage.AppCenter", "org.appmage.Agent", "org.appmage.AppCenter.native", "org.appmage.Assistant.native", "org.gnome.Settings"]) {
      assert.ok(!ids.includes(id), `${name} recommends ${id}`);
      assert.ok(!result.otherApps.some((app) => app.id === id), `${name} offers ${id} under other apps`);
    }
  }
});

test("'Always use' for a .log is saved and the next open goes straight to that app", async () => {
  const svc = service();
  const file = touch("again.log");
  const saved = await svc.setFileAssociation("text/x-log", "vim");
  assert.equal(saved.defaultAppId, "vim");
  assert.equal(svc.store["desktop.associations"]["text/x-log"], "vim");
  const launched = [];
  svc.launchApp = async (id, options) => { launched.push([id, options.filePath]); return { success: true }; };
  await svc.openFile(file);
  assert.deepEqual(launched, [["vim", file]]);
  assert.equal((await svc.getAssociationsForFile(file)).defaultAppId, "vim");
});

test("'Always use' Text Editor for a .log is accepted (the 2026-12-17 MIME_NOT_SUPPORTED refusal)", async () => {
  const svc = service();
  const result = await svc.setFileAssociation("text/x-log", "org.appmage.TextEditor");
  assert.equal(result.verified, true);
});

test("a choice saved for text/plain also covers a .log, the nearer saved choice wins", async () => {
  assert.equal((await service({ "text/plain": "vim" }).getAssociationsForFile(touch("a.log"))).defaultAppId, "vim");
  assert.equal((await service({ "text/plain": "vim", "text/x-log": "org.appmage.TextEditor" }).getAssociationsForFile(touch("b.log"))).defaultAppId, "org.appmage.TextEditor");
});

test("an app that opens no files at all cannot become a default", async () => {
  await assert.rejects(service().setFileAssociation("text/x-log", "org.gnome.Settings"), { code: "MIME_NOT_SUPPORTED" });
});

test("text-like types descend from text/plain; media and archives do not", async () => {
  const { isTextMime, mimeLineage } = await import("../src/client/core/FileTypes.js");
  for (const mime of ["text/x-log", "application/json", "application/x-yaml", "application/toml", "application/x-shellscript", "text/x-systemd-unit", "application/x-desktop", "image/svg+xml", "application/vnd.excalidraw+json", "inode/x-empty"]) {
    assert.ok(isTextMime(mime), mime);
  }
  for (const mime of ["image/png", "video/mp4", "application/zip", "application/pdf", "application/octet-stream"]) assert.equal(isTextMime(mime), false, mime);
  assert.equal(mimeLineage("text/x-log")[1], "text/plain");
});
