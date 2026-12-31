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
  ["letter.eml", "org.appmage.Mail"], // also a mail whose first lines no content check knows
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

// Office is offered only for what it opens; the list is Office's own (OfficeFormats.js).
const OFFICE = new URL("../../office/", import.meta.url);
const LIBREOFFICE = { id: "org.libreoffice.LibreOffice.impress", name: "LibreOffice Impress", rawCommand: "flatpak run org.libreoffice.LibreOffice --impress %U",
  mimeTypes: ["application/vnd.openxmlformats-officedocument.presentationml.presentation", "application/vnd.oasis.opendocument.presentation", "application/vnd.ms-powerpoint", "application/vnd.oasis.opendocument.text", "application/msword"] };

async function officeFormats() {
  const { fileType } = await import("../src/client/core/FileTypes.js");
  const { formatOf } = await import(new URL("src/client/core/OfficeFormats.js", OFFICE));
  const source = fs.readFileSync(new URL("src/client/core/OfficeFormats.js", OFFICE), "utf8");
  const names = [...source.matchAll(/^ {2}"(\.\w+)":/gmu)].map(([, extension]) => extension);
  assert.ok(names.length > 10);
  return names.map((extension) => ({ name: `file${extension}`, mime: fileType(`file${extension}`).mime, opens: formatOf(`file${extension}`).opens }));
}

test("Office declares no file type it cannot open, in its manifest and in its desktop entry", async () => {
  const manifest = JSON.parse(fs.readFileSync(new URL("app.json", OFFICE), "utf8")).mimeTypes;
  const entry = fs.readFileSync(new URL("../../../../../mkosi.extra/usr/share/applications/org.appmage.Office.desktop", import.meta.url), "utf8");
  const desktop = /^MimeType=(.*)$/mu.exec(entry)[1].split(";").filter(Boolean);
  const closed = (await officeFormats()).filter(({ opens }) => !opens);
  assert.ok(closed.length >= 5);
  for (const { name, mime } of closed) assert.deepEqual([name, manifest.includes(mime), desktop.includes(mime)], [name, false, false]);
  assert.deepEqual(manifest.filter((mime) => !desktop.includes(mime)), [], "both say the same");
});

// The parents the system's own database gives these types: without care they open in Files, as archives.
test("an office document is never opened as an archive", async () => {
  const { handlerDistance } = await import("../src/client/core/FileTypes.js");
  const db = { aliases: {}, parents: { "application/java-archive": ["application/zip"], "application/vnd.ms-powerpoint.presentation.macroenabled.12": ["application/vnd.openxmlformats-officedocument.presentationml.presentation"] } };
  const formats = (await officeFormats()).filter(({ mime }) => /officedocument|opendocument|msword|ms-/u.test(mime));
  for (const { mime } of formats) db.parents[mime] = [/msword|ms-/u.test(mime) ? "application/x-ole-storage" : "application/zip"];
  for (const { name, mime } of formats) assert.equal(handlerDistance(["application/zip", "application/x-ole-storage"], mime, db), -1, name);
  assert.equal(handlerDistance(["application/zip"], "application/vnd.ms-powerpoint.presentation.macroEnabled.12", db), -1);
  assert.equal(handlerDistance(["application/zip"], "application/java-archive", db), 1, "a real archive still is one");
});

test("a file Office cannot open: LibreOffice from App Center is offered, and nothing is installed", async () => {
  for (const { name, opens } of await officeFormats()) {
    const svc = service(), launched = [];
    svc.queryXdgMimeDefault = async () => { throw new Error("none"); };
    svc.launchApp = async (id, options) => { launched.push([id, options.filePath]); return { success: true }; };
    const file = touch(name);
    const result = await svc.openFile(file);
    if (opens) { assert.equal(result.code, undefined, name); continue; }
    assert.deepEqual(launched, [["org.appmage.OpenWith", file]], name);
    assert.deepEqual([result.opened, result.code, result.suggestedApp.name, result.suggestedApp.tab], [false, "NO_APP_FOR_FILE_TYPE", "LibreOffice", "catalog/flatpak/flatpak/org.libreoffice.LibreOffice"], name);
    assert.match(result.note, /only after a yes/u);
    assert.equal((await svc.getAssociationsForFile(file)).suggestedApp.id, "org.libreoffice.LibreOffice");
  }
  assert.equal((await service().getAssociationsForFile(touch("photo.png"))).suggestedApp, null);
});

test("with LibreOffice installed the file opens there at once, and a .docx stays with Office", async () => {
  for (const name of ["talk.pptx", "talk.odp", "talk.ppt", "letter.odt", "letter.doc"]) {
    const svc = service(), launched = [];
    svc.apps.push(LIBREOFFICE);
    svc.launchApp = async (id, options) => { launched.push([id, options.filePath]); return { success: true }; };
    const file = touch(name);
    assert.equal((await svc.openFile(file)).code, undefined);
    assert.deepEqual(launched, [[LIBREOFFICE.id, file]]);
    assert.equal((await svc.getAssociationsForFile(file)).suggestedApp, null);
  }
  const svc = service();
  svc.apps.push({ ...LIBREOFFICE, mimeTypes: ["application/vnd.openxmlformats-officedocument.wordprocessingml.document"] });
  assert.equal((await svc.getAssociationsForFile(touch("report.docx"))).defaultAppId, "org.appmage.Office");
});

// The person has only Office: it opens .docx, so nothing needs to be installed for it, and only Office itself, which can
// see that saving would damage a file, asks who else could open it.
test("an app is suggested only when nothing here opens the file; the app that asks can leave itself out", async () => {
  const docx = touch("report.docx"), pptx = touch("talk.pptx"), svc = service();
  assert.equal((await svc.getAssociationsForFile(docx)).suggestedApp, null);
  assert.equal((await svc.fileHandlers("application/vnd.openxmlformats-officedocument.wordprocessingml.document")).suggestedApp, null);
  assert.equal((await svc.getAssociationsForFile(docx, { exceptAppId: "org.appmage.Office" })).suggestedApp.name, "LibreOffice");
  assert.equal((await svc.getAssociationsForFile(pptx)).suggestedApp.name, "LibreOffice");
  svc.apps.push({ ...LIBREOFFICE, mimeTypes: ["application/vnd.openxmlformats-officedocument.wordprocessingml.document"] });
  assert.equal((await svc.getAssociationsForFile(docx, { exceptAppId: "org.appmage.Office" })).suggestedApp, null);
});

test("an old 'always open with Office' for a presentation is not used, wherever it is kept; a valid choice is", async () => {
  const pptx = "application/vnd.openxmlformats-officedocument.presentationml.presentation";
  for (const [saved, system] of [[{ [pptx]: "org.appmage.Office" }, null], [{}, "org.appmage.Office"], [{ [pptx]: "org.appmage.Office" }, "org.appmage.Office"]]) {
    const svc = service(saved), launched = [];
    svc.queryXdgMimeDefault = async () => { if (!system) throw new Error("none"); return system; };
    svc.launchApp = async (id) => { launched.push(id); return { success: true }; };
    const result = await svc.openFile(touch("talk.pptx"));
    assert.deepEqual([launched, result.opened, result.code], [["org.appmage.OpenWith"], false, "NO_APP_FOR_FILE_TYPE"]);
  }
  const svc = service({ "text/x-log": "vim" }), launched = [];
  svc.launchApp = async (id) => { launched.push(id); return { success: true }; };
  await svc.openFile(touch("a.log"));
  assert.deepEqual(launched, ["vim"]);
});
