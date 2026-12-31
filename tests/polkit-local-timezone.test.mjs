// The time zone without a password for whoever is at the computer:
// 21-appmage-local-timezone.rules allows only org.freedesktop.timedate1.set-timezone, only for a
// local and active session. Evaluated here with every AppMage rule in rules.d, in polkit's order.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";

const DIR = new URL("../mkosi.extra/usr/share/polkit-1/rules.d/", import.meta.url);

async function decide(action, subject, only = null) {
  const rules = [];
  const polkit = { Result: { YES: "yes", NO: "no", AUTH_ADMIN: "auth_admin", AUTH_ADMIN_KEEP: "auth_admin_keep", AUTH_SELF: "auth_self", NOT_HANDLED: null }, addRule: f => rules.push(f), log() {}, spawn() { return ""; } };
  for (const name of (await readdir(DIR)).filter(n => n.endsWith(".rules")).sort()) {
    if (only && name !== only) continue;
    new Function("polkit", await readFile(new URL(name, DIR), "utf8"))(polkit);
  }
  const full = { user: "meera", local: true, active: true, isInGroup: () => false, ...subject };
  for (const rule of rules) {
    const result = rule({ id: action, lookup: () => "" }, full);
    if (result !== null && result !== undefined) return result;
  }
  return null; // not handled: the action's own default (auth_admin_keep) applies
}

const RULE = "21-appmage-local-timezone.rules";

test("a local, active user sets the time zone without a password", async () => {
  assert.equal(await decide("org.freedesktop.timedate1.set-timezone", {}, RULE), "yes");
  assert.equal(await decide("org.freedesktop.timedate1.set-timezone", {}), "yes", "with every rule loaded");
});

test("a remote or inactive session still needs an administrator", async () => {
  assert.equal(await decide("org.freedesktop.timedate1.set-timezone", { local: false }, RULE), null);
  assert.equal(await decide("org.freedesktop.timedate1.set-timezone", { active: false }, RULE), null);
  assert.equal(await decide("org.freedesktop.timedate1.set-timezone", { local: false, active: false }), null, "nothing else lets an ordinary remote user in");
});

test("only set-timezone: the clock, network time and RTC mode are unchanged", async () => {
  for (const action of ["org.freedesktop.timedate1.set-time", "org.freedesktop.timedate1.set-ntp", "org.freedesktop.timedate1.set-local-rtc", "org.freedesktop.hostname1.set-static-hostname", "org.freedesktop.locale1.set-locale", "org.freedesktop.locale1.set-keyboard"]) {
    assert.equal(await decide(action, {}, RULE), null, action);
    assert.equal(await decide(action, {}), null, `${action}, with every rule loaded`);
  }
});

test("nothing moves the clock without a password, for an administrator either", async () => {
  // set-local-rtc can set the clock from the hardware clock, and every approval ends at a time of day.
  const administrator = { user: "asha", isInGroup: (group) => group === "wheel" };
  for (const action of ["org.freedesktop.timedate1.set-time", "org.freedesktop.timedate1.set-local-rtc"]) {
    assert.equal(await decide(action, administrator), null, action);
  }
});
