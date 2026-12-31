// A permission, an approval and a wait last their time whatever happens to the clock of the day
// (project/docs/architecture/specs/privilege-elevation-and-root-execution.md, "How long an approval lasts").
import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import { endsIn, hasEnded, timeLeft } from "../../user-session-server/src/runtime-kit/index.js";
import { PlanApprovals } from "../src/server/ai/permissions/PlanApprovals.js";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { DeviceTrust } from "../src/server/devices/trust/DeviceTrust.js";
import { LaunchTickets } from "../src/server/desktop/LaunchTickets.js";
import { RemoteCameraConsent } from "../src/server/helpers/os-config/RemoteCamera.js";
import { PasswordAttempts } from "../src/server/helpers/own-password.js";
import { deposit, take, TTL_MS } from "../src/server/helpers/recovery-key-vault.js";
import KeyringService from "../src/server/services/KeyringService.js";
import OSElevationService from "../src/server/services/OSElevationService.js";
import { dayClockLines } from "../../../../../scripts/check-time-since-start.mjs";

const MINUTE = 60_000, YEAR = 365 * 24 * 60 * MINUTE;

/** The two clocks of a computer: `pass(ms)` moves both, `set(ms)` only the one of the day. */
function clocks(t) {
  let day = 1_798_034_700_000, up = 100;
  t.mock.method(Date, "now", () => day);
  t.mock.method(os, "uptime", () => up);
  return { pass: (ms) => { day += ms; up += ms / 1000; }, set: (ms) => { day += ms; } };
}

test("a year back never makes a permission longer, and one without an end is over", (t) => {
  const clock = clocks(t);
  const permission = endsIn(15 * MINUTE);
  clock.set(-YEAR); clock.pass(14 * MINUTE);
  assert.deepEqual([hasEnded(permission), timeLeft(permission)], [false, MINUTE]);
  clock.pass(MINUTE);
  assert.equal(hasEnded(permission), true);
  for (const nothing of [{}, { expiresAt: Date.now() + MINUTE }, { ...endsIn(MINUTE), expiresAt: undefined }, { ...endsIn(MINUTE), endsAt: NaN }]) assert.equal(hasEnded(nothing), true, JSON.stringify(nothing));
});

test("the wait after wrong passwords is as long as it says, a year back or forward", async (t) => {
  for (const moved of [-YEAR, YEAR]) {
    const clock = clocks(t), attempts = new PasswordAttempts();
    for (let i = 0; i < 5; i += 1) await attempts.check("a", async () => false);
    clock.set(moved);
    assert.equal(attempts.waitSeconds("a"), 15, `${moved}`);
    clock.pass(15_000);
    assert.equal(attempts.waitSeconds("a"), 0);
    t.mock.restoreAll();
  }
});

test("an administrator's approval ends after its time", (t) => {
  const clock = clocks(t);
  const service = Object.create(OSElevationService.prototype);
  Object.assign(service, { activeElevations: new Map(), secret: "s" });
  const { elevationToken } = service.grantElevation({ user: { userId: "u", username: "a" }, appId: "a", scopes: ["settings.system"], method: "pam", until: Date.now() + 10 * MINUTE });
  clock.set(-YEAR); clock.pass(9 * MINUTE);
  assert.ok(service._activeElevation(elevationToken));
  clock.pass(MINUTE);
  assert.equal(service._activeElevation(elevationToken), null, "not longer than root's own approval");
});

test("Allow for 15 minutes ends after 15 minutes", async (t) => {
  const clock = clocks(t);
  const loop = Object.create(AgentToolLoop.prototype);
  loop._timedAllows = new Map([["t", [{ rule: { kind: "command", pattern: "ls *", action: "allow" }, ...endsIn(15 * MINUTE) }]]]);
  Object.assign(loop, { policyByThread: new Map(), toolRegistry: {}, planApprovals: new PlanApprovals() });
  const listed = async () => (await loop.permissionsStatus({ threadId: "t" })).allowances.length;
  assert.equal(await listed(), 1);
  clock.set(-YEAR); clock.pass(16 * MINUTE);
  assert.equal(await listed(), 0);
});

test("a plan approved until a named time ends then, or after as long as that was away", (t) => {
  const clock = clocks(t);
  const item = { tool: "write_file", args: { path: "~/a" } };
  const granted = () => { const plans = new PlanApprovals(); plans.grant("t", [item], { byUser: true, lifetime: { type: "until", until: Date.now() + 60 * MINUTE } }); return plans; };
  const back = granted(), forward = granted();
  clock.set(-YEAR); clock.pass(59 * MINUTE);
  assert.ok(back.covers("t", item.tool, item.args));
  clock.pass(MINUTE);
  assert.equal(back.covers("t", item.tool, item.args), null);
  clock.set(2 * YEAR);
  assert.equal(forward.covers("t", item.tool, item.args), null, "the named time has passed");
});

test("an approval that is over does not stand in the way of a new one", (t) => {
  const clock = clocks(t), plans = new PlanApprovals();
  const item = { tool: "write_file", args: { path: "~/a" } };
  const grant = (minutes, byUser) => plans.grant("t", [item], { byUser, lifetime: { type: "until", until: Date.now() + minutes * MINUTE } });
  grant(60, true);
  clock.set(-YEAR); clock.pass(61 * MINUTE);
  grant(10, false);
  assert.equal(plans.covers("t", item.tool, item.args)?.byUser, false, "the new one counts, without the person's own yes of the old one");
});

test("a refused camera, a device's challenge and a launch ticket", async (t) => {
  const clock = clocks(t);
  const tickets = new LaunchTickets(), trust = new DeviceTrust({ file: "/nonexistent" }), camera = new RemoteCameraConsent({});
  const ticket = tickets.issue({ appId: "a", windowInstanceId: "w", intent: {} });
  trust.challenge(); camera.quietUntil = camera.since() + MINUTE;
  clock.set(-YEAR); clock.pass(10 * MINUTE);
  trust.challenge();
  assert.equal(trust.challenges.size, 1, "the old one is over");
  assert.ok(camera.since() > camera.quietUntil, "it may ask again");
  assert.equal(tickets.redeem({ ticket, windowInstanceId: "w" }), null);
});

test("shown passwords and recovery keys", (t) => {
  const clock = clocks(t);
  const keyring = Object.create(KeyringService.prototype);
  keyring.revealGrants = new Map([["g", { ...endsIn(KeyringService.REVEAL_GRACE_MS), connectionId: "c", windowId: "w" }]]);
  const id = deposit("key");
  assert.equal(keyring.validRevealGrant("g", { connectionId: "c", windowId: "w" }), true);
  clock.set(-YEAR); clock.pass(Math.max(TTL_MS, KeyringService.REVEAL_GRACE_MS));
  assert.equal(keyring.validRevealGrant("g", { connectionId: "c", windowId: "w" }), false);
  assert.equal(take(id), null);
});

test("the check finds a permission that ends by the clock of the day", () => {
  const file = "subsystems/web-runtime/apps/system-ui-server/src/server/services/OSElevationService.js";
  for (const line of ["if (active.expiresAt < Date.now()) {", "x.until > Date.now()", "Date.now() >= entry.expiresAt", "Date.now() - approved.get(key) < APPROVED_OSCFG_TTL_MS", "constructor({ now = Date.now } = {}) {", "f(now = Date.now()) {", "f(now = Date.now(), x) {", "const grant = { expiresAt: Date.now() + TTL };"]) {
    assert.equal(dayClockLines(file, line).length, 1, line);
    assert.equal(dayClockLines(file, `${line} // time of day: saved`).length, 0, line);
    assert.equal(dayClockLines("subsystems/web-runtime/apps/calendar/src/server/Calendar.js", line).length, 0);
  }
  for (const line of ["return entry.expiresAt > now;", "if (now >= grant.until) return null;"]) {
    assert.equal(dayClockLines(file, `const now = Date.now();\n${line}`).length, 1, line);
    assert.equal(dayClockLines(file, `const now = sinceStart();\n${line}`).length, 0, line);
  }
  for (const line of ["if (hasEnded(active)) {", "const now = Date.now();", "const now = Date.now(), held = items.length;", "createdAt: Date.now(),"]) assert.equal(dayClockLines(file, line).length, 0, line);
});
