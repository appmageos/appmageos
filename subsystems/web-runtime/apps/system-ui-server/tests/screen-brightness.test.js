// Storage guide "Groups of an account": the brightness is set through logind for the account's session at the screen.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { setScreenBrightness, NO_BACKLIGHT, NOT_IN_FRONT } from "../src/server/desktop/ScreenBrightness.js";

const LINE = "intel_backlight,backlight,600,50%,1200\n";
/** logind as it is for the session server: a caller in no login session has no "auto" session. */
function logind(sessions) {
  const set = [];
  const open = async (_service, path) => {
    if (/\/auto$/u.test(path)) throw new Error("Caller does not belong to any known session.");
    const own = sessions.find(([id]) => path === `/session/${id}`);
    return {
      ListSessions: async () => sessions.map(([id, uid, seat]) => [id, uid, "someone", seat, `/session/${id}`]),
      GetAll: async () => { if (own[3] === "gone") throw new Error("Unknown object"); return { Active: { value: own[3] } }; },
      SetBrightness: async (...args) => { set.push([path, ...args]); }
    };
  };
  return { set, open };
}
const run = (stdout, ran = []) => async (argv) => { ran.push(argv); return { success: Boolean(stdout), stdout }; };

test("the account's own session in front is named by its path", async () => {
  const { set, open } = logind([["1", 1001, "seat0", true], ["2", 1000, "", true], ["3", 1000, "seat0", "gone"], ["4", 1000, "seat0", true]]);
  await setScreenBrightness(25, { run: run(LINE), uid: 1000, open });
  assert.deepEqual(set, [["/session/4", "backlight", "intel_backlight", 300]]);
});

test("no slider and no request makes the screen black", async () => {
  const { set, open } = logind([["4", 1000, "seat0", true]]);
  for (const percent of [0, 4, 5, 6]) await setScreenBrightness(percent, { run: run(LINE), uid: 1000, open });
  // Seven steps in all: 5 percent is less than half of one.
  await setScreenBrightness(0, { run: run("few,backlight,3,43%,7\n"), uid: 1000, open });
  assert.deepEqual(set.map(([, , , steps]) => steps), [60, 60, 60, 72, 1]);
});

test("behind another account, or without a backlight, it says so and changes nothing", async () => {
  const { set, open } = logind([["1", 1001, "seat0", true], ["4", 1000, "seat0", false]]);
  await assert.rejects(setScreenBrightness(25, { run: run(LINE), uid: 1000, open }), { message: NOT_IN_FRONT });
  await assert.rejects(setScreenBrightness(25, { run: run(""), uid: 1001, open }), { message: NO_BACKLIGHT });
  assert.deepEqual(set, []);
  const late = async (...call) => Object.assign(await logind([["4", 1000, "seat0", true]]).open(...call), { SetBrightness: async () => { throw new Error("Session is not in foreground, refusing."); } });
  await assert.rejects(setScreenBrightness(25, { run: run(LINE), uid: 1000, open: late }), { message: NOT_IN_FRONT }, "another account came to the front in between");
  await assert.rejects(setScreenBrightness(25, { run: run("input3::capslock,leds,0,0%,1"), uid: 1001, open }), { message: NO_BACKLIGHT }, "a keyboard light is no screen");
});

test("Quick Settings, os-cfg, the Assistant and the keys go this way: no brightnessctl of the session server sets it", async () => {
  const read = (file) => readFile(new URL(`../src/server/${file}`, import.meta.url), "utf8");
  assert.match(await read("rpc/SystemRpc.js"), /type === "brightness"\) \{\s*await setScreenBrightness\(/u);
  for (const file of ["rpc/SystemRpc.js", "desktop/LevelKeys.js", "helpers/backlight.js"]) assert.doesNotMatch(await read(file), /"set", String|"brightnessctl", "s/u, file);
});
