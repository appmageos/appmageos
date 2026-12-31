// The session server follows the system time zone without a restart: the
// installer's region page set Asia/Kolkata on the live system, yet the Assistant still said UTC,
// since Node/Bun read /etc/localtime once at start. helpers/system-time-zone.js, fed by
// OSConfigurationService.saveSettings and timedated's PropertiesChanged (SystemBusSettingsService).
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { followSystemTimeZone, systemTimeZone, resetSystemTimeZone, validZone } from "../src/server/helpers/system-time-zone.js";
import { messageTimeStamp } from "../src/server/ai/tools/AgentToolLoop.js";
import { formatReset } from "../src/server/ai/aiAllowance.js";
import { whenOf } from "../src/server/ai/tools/ActionDescription.js";
import SystemBusSettingsService from "../src/server/services/SystemBusSettingsService.js";

const AT = Date.UTC(2026, 11, 16, 9, 0); // 09:00 UTC = 14:30 in Kolkata

function keepTz(t) {
  const before = process.env.TZ;
  t.after(() => { resetSystemTimeZone(); if (before === undefined) delete process.env.TZ; else process.env.TZ = before; });
  process.env.TZ = "UTC"; resetSystemTimeZone();
}

test("the Assistant's time line uses a zone set after start, at once", t => {
  keepTz(t);
  assert.match(messageTimeStamp(AT), /, 09:00 UTC\]$/);
  assert.equal(followSystemTimeZone("Asia/Kolkata"), true);
  assert.equal(systemTimeZone(), "Asia/Kolkata");
  assert.match(messageTimeStamp(AT), /\[Wed 16 Dec 2026, 14:30 GMT\+5:30\]/, "the same message, now in the new zone");
  assert.equal(new Date(AT).getHours(), 14, "plain Date follows too (process.env.TZ)");
  assert.equal(followSystemTimeZone("Asia/Kolkata"), false, "no change, nothing to do");
  assert.equal(followSystemTimeZone("Not/AZone"), false, "an unknown zone is ignored");
  assert.equal(systemTimeZone(), "Asia/Kolkata");
});

test("allowance reset times and approval cards use the system zone by default", t => {
  keepTz(t);
  followSystemTimeZone("Asia/Kolkata");
  assert.equal(formatReset("5h", AT, { now: AT - 60_000 }), "2:30 PM");
  assert.equal(whenOf("2026-12-16T09:00:00Z", { now: new Date("2026-12-20T12:00:00Z") }), "Wed 16 Dec, 2:30 pm");
  assert.equal(formatReset("5h", AT, { now: AT - 60_000, timeZone: "UTC" }), "9:00 AM", "an explicit zone still wins");
});

test("timedated's change announcement moves this process to the new zone", async t => {
  keepTz(t);
  const handlers = [];
  const service = Object.create(SystemBusSettingsService.prototype);
  service.log = { info() {}, warn() {} };
  service.interface = async () => ({ on: (name, fn) => handlers.push([name, fn]), off() {} });
  await service.followTimezone();
  assert.equal(handlers[0][0], "PropertiesChanged");
  handlers[0][1]("org.freedesktop.timedate1", { Timezone: { value: "Europe/Madrid" } });
  assert.equal(systemTimeZone(), "Europe/Madrid");
  handlers[0][1]("org.freedesktop.hostname1", { Timezone: { value: "Asia/Tokyo" } });
  assert.equal(systemTimeZone(), "Europe/Madrid", "other interfaces are ignored");
  await service.followTimezone();
  assert.equal(handlers.length, 1, "subscribed once");
});

test("a Settings or installer save follows the zone timedated accepted; the service starts following at boot", async () => {
  const source = await readFile(new URL("../src/server/services/OSConfigurationService.js", import.meta.url), "utf8");
  const helper = await readFile(new URL("../src/server/helpers/os-config/SystemTime.js", import.meta.url), "utf8");
  assert.match(helper, /await system\.setTimezone\(wanted\.timezone\);[\s\S]{0,400}followSystemTimeZone\(wanted\.timezone\);/);
  assert.doesNotMatch(source + helper, /process\.env\.TZ = /);
  assert.match(source, /getService\?\.\("SystemBusSettingsService"\)\)\.then\(service => service\?\.followTimezone\?\.\(\)\)/);
  assert.equal(validZone("Asia/Kolkata"), "Asia/Kolkata");
  assert.equal(validZone(""), "");
});
