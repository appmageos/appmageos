// Super+/ shows a cheat sheet of the live bindings, grouped by area, and the binding
// reaches people whose wayfire.ini predates it (appmage-compositor-prepare, at every login).
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { parseShortcuts, groupShortcuts, areaOf, keysOf } from "../src/server/desktop/ShortcutList.js";
import DesktopShortcutService from "../src/server/services/DesktopShortcutService.js";

const ROOT = path.resolve(import.meta.dirname, "../../../../..");
const SKEL = path.join(ROOT, "mkosi.extra/etc/skel/.config/wayfire.ini");
const PREPARE = path.join(ROOT, "mkosi.extra/usr/lib/appmage/appmage-compositor-prepare");
const run = promisify(execFile);
const skel = await readFile(SKEL, "utf8");

test("Super + / is bound to the shortcut sheet in the shipped wayfire.ini", () => {
  const sheet = parseShortcuts(skel).find((s) => s.id === "command:shortcuts");
  assert.ok(sheet, "binding_shortcuts is shipped");
  assert.equal(sheet.keys, "Super + /");
  assert.equal(sheet.does, "show the keyboard shortcuts");
  assert.equal(sheet.area, "system");
});

test("the Print Screen key reads as such (it is KEY_SYSRQ on PC keyboards)", () => {
  assert.equal(keysOf("KEY_SYSRQ"), "Print Screen");
  assert.equal(keysOf("<super> KEY_SLASH"), "Super + /");
});

test("the sheet groups every shipped binding by area, in a fixed order", () => {
  const groups = groupShortcuts(parseShortcuts(skel));
  assert.deepEqual(groups.map((g) => g.area), ["apps", "windows", "workspaces", "media", "system"]);
  const where = (id) => groups.find((g) => g.shortcuts.some((s) => s.id === id))?.area;
  assert.equal(where("command:files"), "apps");
  assert.equal(where("command:dock_3"), "apps");
  assert.equal(where("switcher:next_view"), "windows");
  assert.equal(where("command:window_menu"), "windows");
  assert.equal(where("vswitch:binding_2"), "workspaces");
  assert.equal(where("command:workspace_overview"), "workspaces");
  assert.equal(where("command:volume_mute"), "media");
  assert.equal(where("command:lock"), "system");
  for (const g of groups) for (const s of g.shortcuts) assert.deepEqual(Object.keys(s), ["id", "does", "keys"]);
  assert.equal(areaOf("command:media"), "apps", "the Media app is an app, not a media key");
});

test("the shortcut action opens the sheet as a transient surface", async () => {
  const opened = [];
  const service = Object.create(DesktopShortcutService.prototype);
  service.appServer = { getService: async (name) => (name === "DesktopWindowService" ? { openTransientSurface: async (r) => (opened.push(r), { ok: true }) } : null) };
  await service.execute("shortcuts");
  assert.equal(opened[0]?.component, "shortcuts");
  assert.equal(opened[0].behavior.dismissOnEscape, true);
  assert.equal(opened[0].behavior.keyboard, "exclusive");
  const windowService = await readFile(path.join(ROOT, "subsystems/web-runtime/apps/system-ui-server/src/server/services/DesktopWindowService.js"), "utf8");
  assert.match(windowService, /"shortcuts", \/\/ TASK-661/u, "the window service accepts the surface");
});

async function login(home, ini, skelText = skel) {
  const skelPath = path.join(home, "skel.ini");
  await writeFile(skelPath, skelText);
  if (ini !== undefined) await writeFile(path.join(home, ".config/wayfire.ini"), ini);
  await run("bash", [PREPARE], { env: { ...process.env, HOME: home, APPMAGE_WAYFIRE_SKEL: skelPath } });
  return readFile(path.join(home, ".config/wayfire.ini"), "utf8");
}

const withoutSheet = skel.replace(/\nbinding_shortcuts[^\n]*\ncommand_shortcuts[^\n]*\nrelease_binding_shortcuts[^\n]*\nrepeatable_binding_shortcuts[^\n]*\n/u, "\n");

test("a new default shortcut reaches an existing user's wayfire.ini once", async () => {
  assert.notEqual(withoutSheet, skel, "fixture: an older wayfire.ini without the sheet binding");
  const home = await mkdtemp(path.join(os.tmpdir(), "prepare-"));
  try {
    await mkdir(path.join(home, ".config"), { recursive: true });
    const after = await login(home, withoutSheet);
    const added = parseShortcuts(after).find((s) => s.id === "command:shortcuts");
    assert.equal(added?.keys, "Super + /", "the binding was added");
    assert.match(after, /command_shortcuts = curl .*action=shortcuts/u, "with its command");
    assert.match(after, /\[command\][\s\S]*binding_shortcuts[\s\S]*\n\[/u, "inside [command]");
    assert.equal(await login(home), after, "running again changes nothing");

    // The person deletes it: it stays deleted.
    const removed = after.replace(/\nbinding_shortcuts[^\n]*\ncommand_shortcuts[^\n]*\nrelease_binding_shortcuts[^\n]*\nrepeatable_binding_shortcuts[^\n]*/u, "");
    assert.equal(await login(home, removed), removed);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("a default is not added when its keys are already taken", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "prepare-"));
  try {
    await mkdir(path.join(home, ".config"), { recursive: true });
    const mine = withoutSheet.replace("[command]", "[command]\nbinding_notes = <super> KEY_SLASH\ncommand_notes = notes");
    const after = await login(home, mine);
    assert.ok(!after.includes("binding_shortcuts"), "Super + / already opens something else");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
