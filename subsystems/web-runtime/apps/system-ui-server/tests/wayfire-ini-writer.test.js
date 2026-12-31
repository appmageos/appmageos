// Settings of different kinds share the person's wayfire.ini. Saved at the same moment, each one read the file, and the
// last to write put its own old copy back: the others' changes were gone. Every change goes through one locked writer.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { promisify } from "node:util";
import Accessibility from "../src/server/helpers/os-config/Accessibility.js";
import CompositorAnimations from "../src/server/helpers/os-config/CompositorAnimations.js";
import Display from "../src/server/helpers/os-config/Display.js";
import InputDevices from "../src/server/helpers/os-config/InputDevices.js";
import KeyboardShortcuts from "../src/server/helpers/os-config/KeyboardShortcuts.js";
import WindowSnapping from "../src/server/helpers/os-config/WindowSnapping.js";
import Workspaces from "../src/server/helpers/os-config/Workspaces.js";
import PowerService from "../src/server/services/PowerService.js";

const ROOT = path.resolve(import.meta.dirname, "../../../../..");
const SKEL = path.join(ROOT, "mkosi.extra/etc/skel/.config/wayfire.ini");
const quiet = { info() {}, warn() {}, error() {}, debug() {} };

async function person(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), "wayfire-ini-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(path.join(home, ".config/appmage"), { recursive: true });
  const user = { username: "me", uid: 1000, home }, file = path.join(home, ".config/wayfire.ini");
  await writeFile(file, await readFile(SKEL, "utf8"));
  const service = {
    appServer: { getService: async () => { throw new Error("not here"); } }, log: quiet,
    identity: { requireCurrentUser: () => user, getDaemonUser: () => user },
    getCurrentUserPath: (first, ...rest) => path.join(home, ...(typeof first === "string" ? [first] : []), ...rest),
    getCurrentUserConfigDir: () => path.join(home, ".config/appmage"),
    getSettings: async () => ({}), chownToUser() {},
  };
  const make = (Helper) => { const helper = new Helper(service); Object.defineProperty(helper, "log", { value: quiet }); return helper; };
  return { file, user, service, make, read: () => readFile(file, "utf8") };
}

test("settings of every kind saved at the same moment are all in wayfire.ini", async (t) => {
  const me = await person(t), info = { user: me.user };
  const shortcuts = me.make(KeyboardShortcuts);
  shortcuts.shippedFile = SKEL;
  shortcuts.metadataDir = path.join(me.user.home, "none");
  const display = me.make(Display);
  display.exec = async () => ({});
  const animations = me.make(CompositorAnimations);
  me.service.getSettings = async (name) => (name === "animations" ? { duration: 777 } : {});
  await Promise.all([
    me.make(Accessibility).applyCursor({ cursorSize: "large" }, me.user),
    animations.onSettingsChanged({}, info),
    display.onSettingsChanged({ monitors: [{ name: "DP-9", enabled: true, mode: "1920x1080@60", position: "0,0", scale: 1.25, transform: "normal" }] }, info),
    me.make(InputDevices).onSettingsChanged({ mouse_cursor_speed: 0.4321 }, info),
    shortcuts.onSettingsChanged({ bindings: { files: "<super> KEY_J" } }, info),
    me.make(WindowSnapping).onSettingsChanged({ snapToEdges: false }, info),
    me.make(Workspaces).onSettingsChanged({ mode: "fixed", columns: 5, rows: 3 }, info),
    PowerService.prototype._applyIni.call({ config: me.service, log: quiet, asOwner: (run) => run() }, { screenOffMinutes: 21 }),
  ]);
  const text = await me.read(), missing = Object.entries({
    pointer: /^cursor_size = (?!24$)\d+$/mu, animations: /^duration = 777$/mu, monitor: /^\[output:DP-9\]$/mu, mouse: /^mouse_cursor_speed = 0\.432100$/mu,
    shortcut: /^binding_files = <super> KEY_J$/mu, snapping: /^enable_snap = false$/mu, workspaces: /^vwidth = 5$/mu, power: /^dpms_timeout = 1260$/mu,
  }).filter(([, line]) => !line.test(text)).map(([name]) => name);
  assert.deepEqual(missing, []);
});

test("a change is a whole new file or none, and only a changed text is written", async (t) => {
  const { changeWayfireIni } = await import("../src/server/desktop/WayfireIni.js");
  const me = await person(t);
  const before = await me.read(), inode = async () => (await stat(me.file)).ino;
  const first = await inode();
  assert.equal(await changeWayfireIni(me.service, me.user, (text) => text), false);
  await assert.rejects(changeWayfireIni(me.service, me.user, () => undefined), TypeError);
  await assert.rejects(changeWayfireIni(me.service, me.user, () => { throw new Error("no"); }), /no/u);
  assert.deepEqual([await me.read(), await inode()], [before, first], "untouched");
  // A mirrored monitor: the compositor has to read the same text again.
  assert.equal(await changeWayfireIni(me.service, me.user, (text) => text, { always: true }), false);
  assert.equal(await me.read(), before);
  assert.notEqual(await inode(), first, "a new file in its place");
  assert.equal(await changeWayfireIni(me.service, me.user, (text) => `${text}\n[x]\n`), true);
  await rm(me.file);
  assert.equal(await changeWayfireIni(me.service, me.user, () => "new"), null);
  assert.deepEqual((await readdir(path.dirname(me.file))).filter((name) => name.includes("wayfire")), [".wayfire.ini.lock"], "never created, nothing left behind");
});

const PREPARE = path.join(ROOT, "mkosi.extra/usr/lib/appmage/appmage-compositor-prepare"), FROM_SKEL = path.join(ROOT, "mkosi.extra/usr/lib/appmage/appmage-wayfire-ini-from-skel");
const OLD_INI = "[core]\nplugins = alpha command\n[command]\nbinding_media_seek_fwd = <ctrl> <shift> KEY_RIGHT\n";
const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** The sign-in's step before Wayfire starts; HELPER stands in for the keyboard program it runs. */
const prepare = (me, helper = "/dev/null") => promisify(execFile)("bash", [PREPARE],
  { env: { ...process.env, HOME: me.user.home, APPMAGE_WAYFIRE_SKEL: "/nonexistent", APPMAGE_KEYBOARD_HELPER: helper } });

test("a setting saved while the sign-in prepares wayfire.ini stays, and so does what the sign-in changed", async (t) => {
  const { changeWayfireIni } = await import("../src/server/desktop/WayfireIni.js");
  const me = await person(t), save = (name, ms = 0) => changeWayfireIni(me.service, me.user, async (text) => { await pause(ms); return `${text}\n[output:${name}]\nscale = 2\n`; });
  // The setting is first: it has read the file when the sign-in starts.
  await writeFile(me.file, OLD_INI);
  const [, first] = await Promise.all([save("DP-1", 900), pause(300).then(() => prepare(me))]);
  assert.match(await me.read(), /^\[output:DP-1\]$/mu);
  assert.match(await me.read(), /^plugins = .*session-lock/mu, "the sign-in's change");
  assert.match(first.stdout, /^(?:[A-Z_]+=[01]\n){3}$/u, "the session script reads these lines");
  // The sign-in is first: its keyboard step has read the file.
  await writeFile(me.file, OLD_INI);
  const helper = path.join(me.user.home, "helper.py");
  await writeFile(helper, "import sys, time\nini = sys.argv[2]\ntext = open(ini).read()\nopen(ini + '.read', 'w').close()\ntime.sleep(0.8)\nopen(ini, 'w').write(text + '[input]\\nxkb_layout = de\\n')\n");
  const signIn = prepare(me, helper);
  for (let n = 0; n < 200 && !(await stat(`${me.file}.read`).catch(() => null)); n += 1) await pause(20);
  await save("DP-2");
  await signIn;
  assert.match(await me.read(), /^\[output:DP-2\]$/mu);
  assert.match(await me.read(), /^xkb_layout = de$/mu);
  // The live session writes the shipped file again and keeps the monitors.
  await writeFile(me.file, OLD_INI);
  await Promise.all([save("DP-3", 900), pause(300).then(() => promisify(execFile)(FROM_SKEL, [me.file, SKEL]))]);
  assert.match(await me.read(), /^\[output:DP-3\]$/mu);
  assert.match(await me.read(), /^binding_files = /mu, "the shipped file");
});

test("a program that never lets go of the lock holds up neither the sign-in nor a setting", async (t) => {
  const { changeWayfireIni } = await import("../src/server/desktop/WayfireIni.js");
  // Each on its own file and all at once: together they wait one deadline.
  await Promise.all([
    ["sign-in", (me) => prepare(me), /^plugins = .*session-lock/mu],
    ["live session", (me) => promisify(execFile)(FROM_SKEL, [me.file, SKEL]), /^binding_files = /mu],
    ["setting", (me) => changeWayfireIni(me.service, me.user, (text) => `${text}\n[mine]\n`), /^\[mine\]$/mu],
  ].map(async ([name, run, changed]) => {
    const me = await person(t);
    await writeFile(me.file, OLD_INI);
    const stuck = spawn("flock", [path.join(path.dirname(me.file), ".wayfire.ini.lock"), "cat"], { stdio: ["pipe", "pipe", "ignore"] });
    t.after(() => stuck.stdin.end());
    stuck.stdin.write("\n");
    await once(stuck.stdout, "data");
    const start = performance.now();
    await run(me);
    const took = performance.now() - start;
    assert.ok(took > 1800 && took < 4500, `${name}: ${took} ms`);
    assert.match(await me.read(), changed, name);
  }));
});

test("the check finds a program of the image that writes the file without the lock", async () => {
  const { unlockedProgram } = await import(path.join(ROOT, "scripts/check-wayfire-ini-writer.mjs"));
  assert.equal(unlockedProgram('#!/bin/bash\ncp /etc/skel/x "$HOME/.config/wayfire.ini"\n'), 2);
  assert.equal(unlockedProgram('exec 9>>"$HOME/.config/.wayfire.ini.lock"\nflock -w 2 9\nmv new "$HOME/.config/wayfire.ini"\n'), 0);
  assert.equal(unlockedProgram('# about wayfire.ini\necho hello\n'), 0);
  assert.equal(unlockedProgram('cat "$HOME/.config/wayfire.ini" # other-wayfire-ini: only reads it\n'), 0);
});

test("the check finds a direct write however the path got there", async () => {
  const { directWrites } = await import(path.join(ROOT, "scripts/check-wayfire-ini-writer.mjs"));
  const bad = {
    direct: `await writeFile(path.join(home, ".config", "wayfire.ini"), text);`,
    variable: `const ini = this.service.getCurrentUserPath(user, ".config", "wayfire.ini"); const target = ini; await fs.promises.rename(tmp, target);`,
    method: `class A { _file(user) { return path.join(user.home, ".config/wayfire.ini"); } async save() { await writeAtomic(this._file(u), text); } }`,
    imported: `import { wayfireIniPath } from "./WayfireIni.js"; await writeAtomic(wayfireIniPath(service, user), text);`,
    shell: "await run(`sed -i s/a/b/ ${home}/.config/wayfire.ini`);",
  };
  for (const [name, source] of Object.entries(bad)) assert.equal(directWrites(source).length, 1, name);
  const good = `const ini = wayfireIniPath(service, user); const text = await readFile(ini, "utf8"); await writeFile(other, text); log.info("Updated wayfire.ini");`;
  assert.deepEqual(directWrites(good), []);
  assert.deepEqual(directWrites(`// other-wayfire-ini: a private one\nawait writeFile(path.join(dir, "wayfire.ini"), text);`), []);
});
