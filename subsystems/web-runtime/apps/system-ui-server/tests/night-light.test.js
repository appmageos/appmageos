// Night light's warmth and times (Settings > Display). It had one fixed warmth, from 00:00 to 23:59.
import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import NightLight, { knownPlace, pastMidnight, usable, wlsunsetArguments } from "../src/server/helpers/os-config/NightLight.js";
import SystemRpc from "../src/server/rpc/SystemRpc.js";

const LISBON = { latitude: 38.7223, longitude: -9.1393, location: "Lisbon" };
const clock = (place) => ({ widgets: [{ type: "clock", showWeather: true, ...place }] });

async function setUp(t, { place = null, restarts = true, stored = {} } = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), "night-light-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const commands = [], groups = { "night-light": { warmth: 4000, schedule: "always", from: "20:00", until: "07:00", ...stored }, "desktop-canvas": place ? clock(place) : {} };
  const user = { username: "me", home, uid: 1000, gid: 1000 };
  const processes = { runUserCommand: async (command) => { commands.push(command); return { success: restarts, stdout: "active\n" }; } };
  const service = {
    identity: { requireCurrentUser: () => user }, chownToUser() {}, helpers: {},
    getSettings: async (name) => structuredClone(groups[name]),
    saveSettings: async (name, settings) => { groups[name] = { ...groups[name], ...settings }; await service.helpers.NightLight.onSettingsChanged(groups[name], { user }).catch(() => {}); },
    appServer: { getService: async (name) => (name === "OSProcessService" ? processes : service) },
  };
  service.helpers.NightLight = new NightLight(service);
  const rpc = Object.create(SystemRpc.prototype);
  Object.defineProperties(rpc, { appServer: { value: service.appServer }, log: { value: { warn() {}, info() {} } } });
  return { rpc, groups, commands, night: service.helpers.NightLight, file: () => readFile(path.join(home, ".config/appmage/night-light.env"), "utf8") };
}

test("the chosen warmth and times reach the service's file, and a running night light uses them at once", async (t) => {
  const { rpc, commands, file } = await setUp(t);
  const answer = await rpc.setNightLight({ warmth: 3200, schedule: "times", from: "21:30", until: "06:45" });
  assert.deepEqual(answer, { ok: true, warmth: 3200, schedule: "times", from: "21:30", until: "06:45", place: null });
  assert.equal(await file(), "APPMAGE_NIGHT_LIGHT=-t 3200 -T 6500 -s 21:30 -S 06:45 -d 1800\n");
  assert.deepEqual(commands, [["systemctl", "--user", "try-restart", "wlsunset.service"]], "restarted once, and only when it runs");
  assert.equal((await rpc.getNightLight()).on, true);
});

test("the sunset is offered only for a place the person chose, and nothing is looked up", async (t) => {
  assert.equal(knownPlace(clock({ latitude: 12.9716, longitude: 77.5946, location: "Bengaluru" })), null, "every new clock widget starts with it");
  assert.equal(knownPlace(clock({ latitude: 200, longitude: 1 })), null);
  const unknown = await setUp(t);
  assert.equal((await unknown.rpc.setNightLight({ schedule: "sun" })).code, "NIGHT_LIGHT_NO_PLACE");
  assert.equal(unknown.groups["night-light"].schedule, "always", "a refused change is not stored");
  const known = await setUp(t, { place: LISBON });
  assert.equal((await known.rpc.setNightLight({ schedule: "sun" })).place.location, "Lisbon");
  assert.equal(await known.file(), "APPMAGE_NIGHT_LIGHT=-t 4000 -T 6500 -l 38.7223 -L -9.1393\n");
  known.groups["desktop-canvas"] = {};
  assert.equal((await known.rpc.getNightLight()).schedule, "sun", "it keeps its place when the widget is removed");
});

test("times wlsunset cannot follow are refused, and the colours never fade across midnight", async (t) => {
  const { rpc, groups } = await setUp(t);
  assert.equal((await rpc.setNightLight({ schedule: "times", from: "01:00", until: "07:00" })).code, "NIGHT_LIGHT_TIMES");
  assert.equal(groups["night-light"].from, "20:00");
  assert.deepEqual([pastMidnight("20:00", "07:00"), pastMidnight("00:00", "06:00"), pastMidnight("07:00", "20:00"), pastMidnight("20:00", "20:00"), pastMidnight("20:00", "00:00")], [true, true, false, false, false]);
  const times = (from, until) => wlsunsetArguments({ warmth: 4000, schedule: "times", from, until });
  assert.equal(times("23:50", "06:00"), "-t 4000 -T 6500 -s 23:50 -S 06:00 -d 600");
  assert.equal(times("22:00", "00:10"), "-t 4000 -T 6500 -s 22:00 -S 00:10 -d 600");
  assert.equal(times("00:00", "06:00"), "-t 4000 -T 6500 -s 23:59 -S 06:00 -d 60");
});

test("a damaged settings file gives the default night light, never other arguments", () => {
  assert.equal(wlsunsetArguments({ warmth: "9 -o x", schedule: "times", from: "20:00; reboot", until: "7" }), "-t 4000 -T 6500 -s 20:00 -S 07:00 -d 1800");
  assert.equal(wlsunsetArguments({ schedule: "sun", place: { latitude: "1 -T 9", longitude: 2 } }), wlsunsetArguments({}));
  assert.equal(usable(null).warmth, 4000);
});

test("a night light that could not be changed says so", async (t) => {
  const { rpc } = await setUp(t, { restarts: false });
  const answer = await rpc.setNightLight({ warmth: 3000 });
  assert.deepEqual([answer.ok, answer.code], [false, "NIGHT_LIGHT_FAILED"]);
});

test("the service reads the file, and without it is warm all the time as before", async () => {
  const unit = await readFile(new URL("../../../../../mkosi.extra/usr/lib/systemd/user/wlsunset.service", import.meta.url), "utf8");
  assert.ok(unit.includes(`Environment="APPMAGE_NIGHT_LIGHT=${wlsunsetArguments({})}"`));
  assert.match(unit, /^EnvironmentFile=-%h\/\.config\/appmage\/night-light\.env$/mu);
  assert.match(unit, /^ExecStart=\/usr\/bin\/wlsunset \$OUTPUTS \$APPMAGE_NIGHT_LIGHT$/mu);
  const shipped = JSON.parse(await readFile(new URL("../src/server/defaults/night-light.json", import.meta.url), "utf8"));
  assert.deepEqual(shipped, usable({}));
});
