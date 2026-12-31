// Setting the clock by hand: an administrator's approval, only while automatic time is off, and approvals end with it.
import test from "node:test";
import assert from "node:assert/strict";
import { clockMoment, followSystemTimeZone } from "../src/server/helpers/system-time-zone.js";
import SystemRpc from "../src/server/rpc/SystemRpc.js";

function setUp({ token = true, ntp = false, fails = false } = {}) {
  const runs = [], closed = [];
  const services = {
    OSElevationService: { verifyElevationToken: (value, { scopes }) => token && value === "t" && scopes.includes("settings.system"), revokeAllForCurrentUser: async () => { closed.push(true); } },
    SystemBusSettingsService: { getTimeSettings: async () => ({ ntp }) },
    Root1ClientService: { run: async (args) => { runs.push(args); if (fails) throw new Error("raw"); return { ok: true }; } },
  };
  const rpc = Object.create(SystemRpc.prototype);
  Object.defineProperties(rpc, { appServer: { value: { getService: async (name) => services[name] } }, log: { value: { warn() {} } } });
  return { runs, closed, set: (date = "2026-12-23", time = "14:05") => rpc.setClock({ date, time }, { elevationToken: "t" }) };
}

test("the time is taken in the computer's zone; a time that does not exist is refused", () => {
  const before = process.env.TZ;
  try {
    followSystemTimeZone("Europe/Madrid");
    assert.equal(clockMoment("2026-12-23", "14:05"), Date.UTC(2026, 11, 23, 13, 5));
    assert.equal(clockMoment("2026-03-29", "02:30"), null, "skipped by summer time");
    assert.deepEqual([clockMoment("2026-02-30", "10:00"), clockMoment("2019-12-31", "10:00"), clockMoment("2100-01-01", "10:00"), clockMoment("2026-01-01", "24:00")], [null, null, null, null]);
  } finally { if (before === undefined) delete process.env.TZ; else process.env.TZ = before; }
});

test("it goes through Root1 with an approval, and the approvals end", async () => {
  const { set, runs, closed } = setUp();
  assert.deepEqual(await set(), { ok: true });
  assert.deepEqual(runs, [["clock-set", String(clockMoment("2026-12-23", "14:05"))]]);
  assert.equal(closed.length, 1);
});

test("without an approval, with automatic time on, or with a wrong date nothing is asked of Root1; a failure is said in plain words", async () => {
  for (const [options, date, code] of [[{ token: false }, undefined, "ADMIN_REQUIRED"], [{ ntp: true }, undefined, "CLOCK_AUTOMATIC"], [{}, "2026-02-30", "CLOCK_INVALID"]]) {
    const { set, runs } = setUp(options);
    assert.deepEqual([(await set(date)).code, runs.length], [code, 0]);
  }
  const { set, closed } = setUp({ fails: true });
  assert.deepEqual([await set(), closed.length], [{ ok: false, code: "CLOCK_FAILED", error: "The clock could not be set." }, 1],
    "a call without an answer may have set the clock, so the approvals end");
});

test("automatic time goes through Root1 with an approval, and the answer is what the computer has", async () => {
  const turn = async ({ token = true, before = true, fails = false, becomes, closed = [] } = {}, enabled = false) => {
    let ntp = before; const runs = [];
    const services = {
      OSElevationService: { verifyElevationToken: (value, { scopes }) => token && value === "t" && scopes.includes("settings.system"), revokeAllForCurrentUser: async () => { closed.push(true); } },
      SystemBusSettingsService: { getTimeSettings: async () => { if (ntp === "unknown") throw new Error("raw"); return { ntp }; } },
      Root1ClientService: { run: async (args) => { runs.push(args); if (becomes !== undefined) ntp = becomes; if (fails) throw Object.assign(new Error("raw"), { type: `org.appmage.Root1.Error.${fails}` }); return { ok: true }; } },
    };
    class Quick extends SystemRpc { static READ_AGAIN_MS = 0; }
    const rpc = Object.create(Quick.prototype);
    Object.defineProperties(rpc, { appServer: { value: { getService: async (name) => services[name] } }, log: { value: { warn() {} } } });
    return [await rpc.setAutomaticTime({ enabled }, { elevationToken: "t" }), runs];
  };
  const failed = (automatic) => ({ ok: false, code: "AUTOMATIC_TIME_FAILED", error: "Automatic network time could not be changed.", automatic });
  assert.deepEqual(await turn({ becomes: false }), [{ ok: true, automatic: false }, [["automatic-time-set", "off"]]]);
  assert.deepEqual(await turn({ before: false, becomes: true }, true), [{ ok: true, automatic: true }, [["automatic-time-set", "on"]]]);
  assert.deepEqual((await turn({}))[0], failed(true), "a yes that changed nothing is a failure");
  assert.deepEqual((await turn({ fails: true }))[0], failed(true));
  assert.deepEqual((await turn({ fails: true, becomes: false }))[0], { ok: true, automatic: false }, "no answer, but it was done");
  assert.deepEqual((await turn({ before: "unknown" }))[0], failed(null), "not knowing is not a success");
  const closed = [];
  assert.deepEqual((await turn({ fails: "NotAuthorized", closed }))[0], { ok: false, code: "ADMIN_REQUIRED", error: "The administrator's approval has ended.", automatic: true });
  assert.equal(closed.length, 1, "the session's copy of the approval ends too, or the password would not be asked for");
  const [answer, runs] = await turn({ token: false });
  assert.deepEqual([answer.code, runs], ["ADMIN_REQUIRED", []]);
});
