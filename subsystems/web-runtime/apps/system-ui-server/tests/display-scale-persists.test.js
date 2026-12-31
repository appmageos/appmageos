// The display scale a person sets must survive saving other settings, a session restart and a reboot, on the live
// session and on an installed system (2026-12-17 on a test VM):
// (a) a 200% scale saved in Settings came back at 125% after a session restart: the live session copied the shipped
//     wayfire.ini over the user's at every start, and the user's [output:*] sections went with it;
// (b) a display save with no monitors deleted every [output:*] section, and Wayfire, which reloads the file, dropped
//     the live scale to 100%;
// (c) the 125% itself was a dev VM's [output:Virtual-1] section pulled into /etc/skel, so every QEMU VM got it.
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import Display, { withOutputSections } from "../src/server/helpers/os-config/Display.js";

const ROOT = path.resolve(import.meta.dirname, "../../../../..");
const FROM_SKEL = path.join(ROOT, "mkosi.extra/usr/lib/appmage/appmage-wayfire-ini-from-skel");
const SKEL = path.join(ROOT, "mkosi.extra/etc/skel/.config/wayfire.ini");
const run = promisify(execFile);

const INI = `# my wayfire
[core]
plugins = appmage-remote

[output:DP-4]
mode = 1920x1080@60
position = 0,0
transform = normal
scale = 1.250000

[input]
xkb_layout = us
`;

/** Display helper on a temporary home; returns { save(settings), ini(), commands }. */
async function displayOn(content, saved = []) {
  const home = await mkdtemp(path.join(os.tmpdir(), "display-"));
  const ini = path.join(home, ".config", "wayfire.ini");
  await mkdir(path.dirname(ini), { recursive: true });
  await writeFile(ini, content);
  const user = { username: "person", uid: 1000 };
  const service = {
    identity: { requireCurrentUser: () => user, getDaemonUser: () => user },
    getCurrentUserPath: (_user, ...parts) => path.join(home, ...parts),
    getSettingsStrict: async () => { if (saved instanceof Error) throw saved; return { monitors: saved }; },
    log: { info() {}, error() {}, warn() {}, debug() {} }
  };
  const display = new Display(service);
  const commands = [];
  display.exec = async (file, args) => { commands.push([file, ...args].join(" ")); return { stdout: "", stderr: "" }; };
  display.execFile = async () => ({ stdout: "{}" });
  return {
    start: () => display.applyRecommendedScales(),
    written: async () => { const at = await stat(ini, { bigint: true }); return `${at.ino} ${at.mtimeNs}`; },
    save: settings => display.onSettingsChanged(settings, { user }),
    ini: () => readFile(ini, "utf8"),
    commands,
    cleanup: () => rm(home, { recursive: true, force: true })
  };
}

const sectionOf = (text, name) => {
  const match = text.match(new RegExp(`\\[output:${name}\\]\\n([^[]*)`, "u"));
  return match ? match[1].trim() : null;
};

test("saving display settings without monitors keeps the current layout and scale", async () => {
  for (const settings of [{}, { monitors: [] }, { monitors: null }, { nightLight: true }]) {
    const d = await displayOn(INI);
    try {
      await d.save(settings);
      assert.equal(await d.ini(), INI, JSON.stringify(settings));
      assert.equal(d.commands.length, 0, "nothing applied");
    } finally { await d.cleanup(); }
  }
});

// How the compositor's settings read a resolution (wf-config 0.11, output_config::mode_t): "%d x %d @ %d" with nothing
// after it, else the whole line is dropped and the monitor shows its default; a rate below 1000 is in hertz.
const readBack = (value) => {
  const m = /^(\d+)x(\d+)(?:@(\d+))?$/u.exec(value);
  if (!m) return value === "auto" || value === "off" ? value : null;
  const rate = Number(m[3] || 0);
  return [Number(m[1]), Number(m[2]), rate < 1000 ? rate * 1000 : rate];
};
const modeIn = (text, name) => /^mode = (.*)$/mu.exec(sectionOf(text, name))?.[1];

test("the compositor reads the chosen resolution and refresh rate, to the thousandth", async () => {
  const d = await displayOn(INI);
  try {
    for (const [mode, read] of [
      ["1440x900@59.887001", [1440, 900, 59887]], ["1920x1080@59.94", [1920, 1080, 59940]], ["1920x1080@119.88", [1920, 1080, 119880]],
      ["2560x1440@143.97", [2560, 1440, 143970]], ["2560x1440@143.973007", [2560, 1440, 143973]], ["3840x2160@23.976", [3840, 2160, 23976]],
      ["1920x1080@60", [1920, 1080, 60000]], ["1920x1080@60.000000", [1920, 1080, 60000]], ["1501x903@74.999001", [1501, 903, 74999]],
      ["1280x720", [1280, 720, 0]]
    ]) {
      await d.save({ monitors: [{ name: "HDMI-A-1", mode, position: "1920,-120", transform: "90", scale: 1.25 }] });
      const text = await d.ini();
      assert.deepEqual(readBack(modeIn(text, "HDMI-A-1")), read, String(mode));
      assert.match(sectionOf(text, "HDMI-A-1"), /\nposition = 1920,-120\ntransform = 90\nscale = 1\.250000$/u);
    }
    for (const mode of ["auto", undefined]) assert.equal(modeIn(withOutputSections("", [{ name: "DP-1", mode }]), "DP-1"), "auto");
  } finally { await d.cleanup(); }
});

test("after an upgrade from 0.3.1 its resolutions are repaired once, and nothing else in the file changes", async () => {
  // As 0.3.1 wrote it, with a line of the person's own.
  const before = `${INI.replace("mode = 1920x1080@60\n", "mode = 1920x1080@60.000000\n")}
# mode = 800x600@60.317
[output:HDMI-A-1]
mode = 2560x1440@143.973007
position = 1536,-40
transform = 270
scale = 1.500000

[output:DP-1]
mode = off

[output:DP-2]
mode = auto
position = 0,0
transform = normal
scale = 1.000000

[output:DP-3]
mode = mirror HDMI-A-1
`;
  const d = await displayOn(before);
  try {
    await d.start();
    const after = await d.ini();
    assert.equal(after, before.replace("1920x1080@60.000000", "1920x1080@60000").replace("2560x1440@143.973007", "2560x1440@143973"));
    assert.deepEqual(readBack(modeIn(after, "HDMI-A-1")), [2560, 1440, 143973]);
    const written = await d.written();
    await d.start();
    assert.equal(await d.written(), written, "the second sign-in doesn't write the file");
  } finally { await d.cleanup(); }
});

test("the first sign-in after an upgrade gives a virtual machine's desktop its window's size again, unless a size was chosen", async () => {
  const before = "[output:Virtual-1]\nmode = 1920x1080@60\nposition = 0,0\n";
  for (const [saved, after] of [[[{ name: "Virtual-1", mode: "1920x1080@60" }], "[output:Virtual-1]\nposition = 0,0\n"], [[{ name: "Virtual-1", mode: "1920x1080@60", ownSize: true }], before], [new Error("damaged"), before]]) {
    const d = await displayOn(before, saved);
    try { await d.start(); assert.equal(await d.ini(), after); } finally { await d.cleanup(); }
  }
});

test("a saved scale is written for that monitor only, everything else in the file kept", async () => {
  for (const scale of [1, 1.25, 1.5, 1.75, 2]) {
    const d = await displayOn(`${INI}\n[output:HDMI-A-1]\nmode = 2560x1440@60\nposition = 1536,0\ntransform = normal\nscale = 1.500000\n`);
    try {
      await d.save({ monitors: [{ name: "DP-4", enabled: true, mode: "1920x1080", position: "0,0", transform: "normal", scale }] });
      const text = await d.ini();
      assert.match(sectionOf(text, "DP-4"), new RegExp(`scale = ${scale.toFixed(6)}`, "u"), `scale ${scale}`);
      assert.match(sectionOf(text, "HDMI-A-1"), /scale = 1\.500000/u, "the other monitor's section is kept");
      assert.ok(text.startsWith("# my wayfire\n[core]"), "the preamble and other sections are kept");
      assert.match(text, /\[input\]\nxkb_layout = us/u);
      assert.equal((text.match(/\[output:DP-4\]/gu) || []).length, 1, "one section per monitor");
      assert.match(d.commands[0], new RegExp(`--output DP-4 .*--scale ${scale}`, "u"));
    } finally { await d.cleanup(); }
  }
});

test("a monitor switched off stays off after a restart", async () => {
  const d = await displayOn(INI);
  try {
    await d.save({ monitors: [{ name: "DP-4", enabled: false }] });
    assert.equal(sectionOf(await d.ini(), "DP-4"), "mode = off");
  } finally { await d.cleanup(); }
});

test("a monitor saved without an enabled field is switched on live, as it is written in the file", async () => {
  const display = await displayOn(INI);
  try {
    await display.save({ monitors: [{ name: "DP-4", mode: "1920x1080@60", scale: 2 }] });
    assert.match(display.commands[0], /--output DP-4 --on --mode 1920x1080@60Hz .*--scale 2 /u);
    assert.doesNotMatch(display.commands[0], /--off/u);
    assert.match(sectionOf(await display.ini(), "DP-4"), /scale = 2\.000000/u);
  } finally {
    await display.cleanup();
  }
});

test("a live session start takes the shipped defaults but keeps the person's display layout", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "live-ini-"));
  try {
    const skel = path.join(dir, "skel.ini");
    const user = path.join(dir, "home", ".config", "wayfire.ini");
    await writeFile(skel, "[core]\nplugins = appmage-remote appmage-capture\n\n[output:DP-4]\nscale = 1.250000\n");
    // First start: no file yet, the shipped one as is.
    await run("python3", [FROM_SKEL, user, skel]);
    assert.equal(await readFile(user, "utf8"), await readFile(skel, "utf8"));
    // The person chose 200% (Settings wrote this) and the session restarts: defaults refreshed, 200% kept.
    await writeFile(user, "[core]\nplugins = old\n\n[output:DP-4]\nmode = 1920x1080\nscale = 2.000000\n");
    await run("python3", [FROM_SKEL, user, skel]);
    const text = await readFile(user, "utf8");
    assert.match(text, /plugins = appmage-remote appmage-capture/u, "the shipped defaults are refreshed");
    assert.equal((text.match(/\[output:DP-4\]/gu) || []).length, 1);
    assert.match(sectionOf(text, "DP-4"), /scale = 2\.000000/u, "the person's scale is kept");
    // Idempotent.
    await run("python3", [FROM_SKEL, user, skel]);
    assert.equal(await readFile(user, "utf8"), text);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("the live session uses that refresh, not a plain copy", async () => {
  const script = await readFile(path.join(ROOT, "mkosi.extra/usr/local/bin/appmage-live-session"), "utf8");
  assert.match(script, /appmage-wayfire-ini-from-skel "\$HOME\/\.config\/wayfire\.ini" \/etc\/skel\/\.config\/wayfire\.ini/u);
  const sync = await readFile(path.join(ROOT, "scripts/sync-all.sh"), "utf8");
  assert.match(sync, /appmage-wayfire-ini-from-skel:\/usr\/lib\/appmage\/appmage-wayfire-ini-from-skel/u);
});

test("the shipped defaults carry no display layout, and pulling a dev config never adds one", async () => {
  assert.doesNotMatch(await readFile(SKEL, "utf8"), /^\s*\[output:/mu);
  const justfile = await readFile(path.join(ROOT, "Justfile"), "utf8");
  const pull = justfile.slice(justfile.indexOf("pull-config instance"), justfile.indexOf("watch-sync:"));
  assert.match(pull, /\[output:/u, "pull-config strips [output:*] sections");
});

// A new screen starts at its recommended scale, once; the person's choice then wins.
test("recommended scale: written once for a screen with no section, never over the person's", async () => {
  const { withRecommendedScales } = await import("../src/server/helpers/os-config/Display.js");
  const base = "[core]\nplugins = foo\n";
  const once = withRecommendedScales(base, { "eDP-1": 1.25, "HDMI-A-1": 1 });
  assert.equal(once, "[core]\nplugins = foo\n\n[output:eDP-1]\nscale = 1.250000\n");
  assert.equal(withRecommendedScales(once, { "eDP-1": 1.5 }), once, "a section that exists is the person's");
  const chosen = "[core]\n\n[output:eDP-1]\nmode = 1920x1080@60000\nscale = 1.000000\n";
  assert.equal(withRecommendedScales(chosen, { "eDP-1": 1.25 }), chosen, "100 % kept in Settings stays");
  assert.equal(withRecommendedScales(base, { "bad name]": 1.5, "DP-1": 3, "DP-2": "x" }), base, "only real names and offered steps");
  assert.equal(withRecommendedScales(base, null), base);
});

test("recommended scale: the session writes it at start and never waits for it", async () => {
  const fsp = await import("node:fs/promises");
  const os = await import("node:os");
  const pathMod = await import("node:path");
  const { default: Display } = await import("../src/server/helpers/os-config/Display.js");
  const dir = await fsp.mkdtemp(pathMod.join(os.tmpdir(), "display-rec-"));
  const ini = pathMod.join(dir, "wayfire.ini");
  await fsp.writeFile(ini, "[core]\n");
  const logs = [];
  const display = new Display({ identity: { getDaemonUser: () => ({ username: "u", uid: 1000 }) }, getSettingsStrict: async () => ({}), getCurrentUserPath: () => ini, log: { info: (m) => logs.push(m), warn: (m) => logs.push(m) } });
  display.execFile = async (file, args) => { assert.deepEqual(args.slice(-1), ["--recommend"]); return { stdout: '{"eDP-1":1.25}\n' }; };
  await display.applyRecommendedScales();
  assert.match(await fsp.readFile(ini, "utf8"), /\[output:eDP-1\]\nscale = 1\.250000/u);
  await fsp.rm(dir, { recursive: true, force: true });
});

// 0.3.0 test laptop live, 2026-12-19: at startup there was no request ("Authenticated OS user context is required") and
// the live session wrote wayfire.ini 1.9 s after the server started, so live stayed at 100% on a 125% screen.
test("recommended scale at startup: no request needed, and it waits for wayfire.ini to appear", async () => {
  const fsp = await import("node:fs/promises");
  const os = await import("node:os");
  const pathMod = await import("node:path");
  const { default: Display } = await import("../src/server/helpers/os-config/Display.js");
  const dir = await fsp.mkdtemp(pathMod.join(os.tmpdir(), "display-live-"));
  const ini = pathMod.join(dir, "wayfire.ini");
  const identity = { requireCurrentUser: () => { throw new Error("Authenticated OS user context is required."); }, getDaemonUser: () => ({ username: "appmage", uid: 947, home: dir }) };
  const display = new Display({ identity, getSettingsStrict: async () => ({}), getCurrentUserPath: () => ini, log: { info() {}, warn() {} } });
  display.execFile = async () => ({ stdout: '{"eDP-1":1.25}\n' });
  setTimeout(() => fsp.writeFile(ini, "[core]\n"), 120);
  await display.applyRecommendedScales({ waitMs: 3000, pollMs: 20 });
  assert.match(await fsp.readFile(ini, "utf8"), /\[output:eDP-1\]\nscale = 1\.250000/u);
  // Never appears: gives up at the deadline, writes nothing.
  const missing = pathMod.join(dir, "never.ini");
  const late = new Display({ identity, getSettingsStrict: async () => ({}), getCurrentUserPath: () => missing, log: { info() {}, warn() {} } });
  late.execFile = display.execFile;
  const started = Date.now();
  await late.applyRecommendedScales({ waitMs: 150, pollMs: 20 });
  assert.ok(Date.now() - started < 1500);
  await assert.rejects(fsp.access(missing));
  await fsp.rm(dir, { recursive: true, force: true });
});
