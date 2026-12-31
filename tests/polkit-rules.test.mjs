// Every polkit rule against every kind of caller: who gets YES without a password, in one table.
// privilege-elevation-and-root-execution.md "polkit rules": a new YES shows here and needs its reason.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";

const RULES = new URL("../mkosi.extra/usr/share/polkit-1/rules.d/", import.meta.url);
const ACTIONS = new URL("../mkosi.extra/usr/share/polkit-1/actions/", import.meta.url);

const person = { user: "meera", groups: [], session: "3", local: true, active: true };
const CALLERS = {
  "at the computer": person,
  "remote session": { ...person, local: false },
  "inactive session": { ...person, active: false },
  "no session": { ...person, session: "", local: false, active: false, system_unit: "user@1000.service" },
  "administrator, no session": { ...person, groups: ["wheel"], session: "", local: false, active: false, system_unit: "user@1000.service" },
  "the session server": { ...person, session: "", local: false, active: false, system_unit: "user-session-server@1000.service" },
  "a service named like it": { ...person, session: "", local: false, active: false, system_unit: "user-session-server@1000.service.d-x.service" },
  "administrator, remote session": { ...person, groups: ["wheel"], local: false },
  "live user, remote session": { ...person, user: "appmage", local: false },
  "service appmage-agent": { user: "appmage-agent", groups: [], session: "", local: false, active: false },
  "service appmage-mesh": { user: "appmage-mesh", groups: [], session: "", local: false, active: false },
};

const login1 = verbs => verbs.flatMap(v => [`org.freedesktop.login1.${v}`, `org.freedesktop.login1.${v}-multiple-sessions`]);
const POWER = login1(["reboot", "power-off", "suspend"]);
const CLOCK = ["org.freedesktop.timedate1.set-timezone", "org.freedesktop.hostname1.set-static-hostname"];
// Setting the clock is not among them (Root1 SetClock, clock.py): approvals end at a time of day.
// Caller: what it gets without a password, and why it is not the action's own default.
const YES = {
  "at the computer": [...POWER, CLOCK[0]],
  "remote session": [],
  "inactive session": [],
  "no session": [],
  "administrator, no session": [...CLOCK, "org.appmage.installer.execute"],
  // It checks the person, or is the login screen's own, and shows the prompt before it calls.
  "the session server": POWER,
  "a service named like it": [],
  // Administrators, in any session: the computer's clock and name; the installer exists on the live
  // medium only.
  "administrator, remote session": [...CLOCK, "org.appmage.installer.execute"],
  "live user, remote session": CLOCK,
  "service appmage-agent": ["org.appmage.remote-session.control", "org.appmage.machine-lost.lock", "org.appmage.machine-removed.clear", "org.appmage.machines.own-image"],
  "service appmage-mesh": ["org.appmage.mesh.manage"],
};

async function load() {
  const rules = [], texts = [];
  const polkit = { Result: { YES: "yes", NO: "no", AUTH_ADMIN: "auth_admin", AUTH_ADMIN_KEEP: "auth_admin_keep", AUTH_SELF: "auth_self", NOT_HANDLED: null }, addRule: f => rules.push(f), log() {} };
  for (const name of (await readdir(RULES)).filter(n => n.endsWith(".rules")).sort()) {
    texts.push(await readFile(new URL(name, RULES), "utf8"));
    new Function("polkit", texts.at(-1))(polkit);
  }
  for (const name of await readdir(ACTIONS)) texts.push(await readFile(new URL(name, ACTIONS), "utf8"));
  const actions = new Set(texts.join("\n").match(/\borg\.(?:appmage|freedesktop)\.[a-z0-9]+(?:[.-][a-z0-9]+)*\b/gu));
  for (const verb of ["reboot", "power-off", "suspend", "hibernate", "halt"]) for (const more of ["", "-multiple-sessions", "-ignore-inhibit"]) actions.add(`org.freedesktop.login1.${verb}${more}`);
  return { actions, decide(id, caller, agent = false) {
    const subject = { ...caller, isInGroup: g => caller.groups.includes(g) };
    for (const rule of rules) {
      const result = rule({ id, lookup: key => (agent && key === "appmage.session-agent" ? "true" : "") }, subject);
      if (result !== null && result !== undefined) return result;
    }
    return null;
  } };
}

test("each kind of caller gets a yes without a password for exactly these actions", async () => {
  const { actions, decide } = await load();
  assert.ok(actions.size > 40);
  for (const [name, caller] of Object.entries(CALLERS)) {
    assert.deepEqual([...actions].filter(id => decide(id, caller) === "yes").sort(), [...new Set(YES[name])].sort(), name);
  }
});

test("nobody goes on over something that blocks a shutdown without an administrator", async () => {
  const { actions, decide } = await load();
  for (const caller of Object.values(CALLERS)) for (const id of [...actions].filter(a => a.endsWith("-ignore-inhibit"))) assert.equal(decide(id, caller), null, id);
});

test("the session agent's mark, which only Root1 can set, never opens power or the installer", async () => {
  const { actions, decide } = await load();
  const opened = [...actions].filter(id => decide(id, CALLERS["remote session"], true) === "yes");
  assert.ok(opened.length > 10 && opened.every(id => id.startsWith("org.appmage.") && !id.includes("installer")), opened.join(" "));
});

test("nobody changes or removes an account past Root1, an administrator with a password neither", async () => {
  const { decide } = await load();
  for (const id of ["org.freedesktop.home1.create-home", "org.freedesktop.home1.remove-home", "org.freedesktop.home1.update-home",
    "org.freedesktop.home1.update-home-by-owner", "org.freedesktop.accounts.user-administration"]) {
    for (const [name, caller] of Object.entries(CALLERS)) assert.equal(decide(id, caller), "no", `${id}: ${name}`);
  }
});

test("a remote session opens without a password for the machine agent only; an administrator is asked for it", async () => {
  const id = "org.appmage.remote-session.control";
  const { decide } = await load();
  for (const [name, caller] of Object.entries(CALLERS)) assert.equal(decide(id, caller), name === "service appmage-agent" ? "yes" : null, name);
  const policy = await readFile(new URL("org.appmage.subsystem.policy", ACTIONS), "utf8");
  const defaults = new RegExp(`<action id="${id}">[\\s\\S]*?<defaults>(.*?)</defaults>`, "u").exec(policy)[1];
  assert.deepEqual([...defaults.matchAll(/<allow_\w+>(\w+)</gu)].map(m => m[1]), ["auth_admin", "auth_admin", "auth_admin"]);
});
