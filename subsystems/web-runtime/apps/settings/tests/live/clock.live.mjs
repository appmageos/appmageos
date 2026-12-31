// Settings › Date & Time with an administrator: automatic time off and on, the clock set by hand, and an approval that ended
// while the page stayed open (that one waits a quarter of an hour). At the end the clock is the network's again.
// Run as root on a test machine, with somebody (or the runner) for the password:
// just test-app-script <instance> <uid> settings/tests/live/clock.live.mjs
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { LiveApp } from "./live-app.mjs";
import { run, said, steps } from "../helpers/administrator-steps.js";

const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Settings", name: "Settings" });
const { shown, click, page, reads, passwordFor } = steps(app);
const BOX = "#clock-ntp-checkbox", APPROVAL_MS = 15 * 60_000;
const automatic = async () => (await said("timedatectl", "show", "--property=NTP", "--value")).trim() === "yes";
const started = Date.now() - performance.now();
/** Seconds the clock is ahead of what it would be had nobody touched it. */
const ahead = () => (Date.now() - performance.now() - started) / 1000;
if (!await automatic()) throw new Error("Automatic time is off already; this script starts and ends with it on");
app.cleanup(async () => {
  if (!await automatic()) await run("timedatectl", ["set-ntp", "true"]);
  await app.until(async () => Math.abs(ahead()) < 5, "The clock is not right again", 120_000);
  assert.equal(await automatic(), true);
});
const turn = async (on) => {
  await app.person([{ action: "check", selector: BOX, value: on }]);
  await app.until(async () => await automatic() === on, `Automatic time is not ${on}`, 100_000);
  await app.until(() => shown(`const box = document.querySelector("${BOX}"); return box.checked === ${on} && !box.disabled;`), "The switch shows something else");
};

try {
  await app.test("A person turns automatic time off", { job: "date-time-network-time", way: "person" }, async () => {
    await app.openFromLauncher();
    await page("locale");
    passwordFor("automatic time off");
    await turn(false);
    assert.equal(await shown('return document.querySelector("#clock-by-hand").hidden;'), false, "The clock can't be set by hand");
  });
  await app.test("Without an administrator the clock stays as it is", { job: ["date-time-network-time", "date-time-clock-by-hand"], way: "failure" }, async () => {
    for (const [method, input] of [["setAutomaticTime", { enabled: true }], ["setClock", { date: "2030-01-01", time: "10:00" }]]) {
      const answer = await app.rpc(`SystemRpc.${method}`, input).catch(() => ({ ok: false }));
      assert.equal(answer.ok, false, `${method} needs no administrator`);
    }
    assert.ok(!await automatic() && Math.abs(ahead()) < 5);
  });
  await app.test("A person sets the clock by hand", { job: "date-time-clock-by-hand", way: "person" }, async () => {
    const zone = (await said("timedatectl", "show", "--property=Timezone", "--value")).trim();
    // Back, not ahead: a wait of this script must not end early by it.
    const time = new Intl.DateTimeFormat("sv-SE", { timeZone: zone, dateStyle: "short", timeStyle: "short" }).format(new Date(Date.now() - 10 * 60_000)).split(" ");
    await app.person([{ action: "eval", code: `for (const [id, value] of [["clock-date", ${JSON.stringify(time[0])}], ["clock-time", ${JSON.stringify(time[1])}]]) { const field = document.getElementById(id); field.value = value; for (const kind of ["input", "change"]) field.dispatchEvent(new Event(kind, { bubbles: true })); } return true;` }]);
    await click("#clock-set");
    await app.until(async () => ahead() < -8 * 60 && ahead() > -12 * 60, "The clock was not set", 60_000);
    await reads("The clock is set.");
  });
  await app.test("Automatic time on again asks once more, and the clock is right", { job: "date-time-network-time", way: "person" }, async () => {
    passwordFor("automatic time on, because every approval ends when the clock is set");
    await turn(true);
    await app.until(async () => Math.abs(ahead()) < 5, "The clock is not right again", 120_000);
  });
  await app.test("After closing Settings the switch shows what the computer does", { job: "date-time-network-time", way: "reopen" }, async () => {
    await app.close();
    await app.openFromLauncher();
    await page("locale");
    await app.until(() => shown(`return document.querySelector("${BOX}")?.checked === true;`), "The switch is off");
    assert.equal(await automatic(), true);
  });
  // Last: the screen locks itself while this one waits.
  await app.test("An approval that ended while the page was open is asked for again", { job: "date-time-network-time", way: "failure" }, async () => {
    await new Promise((done) => setTimeout(done, APPROVAL_MS + 20_000));
    passwordFor("automatic time off, after the approval has ended");
    await turn(false);
    assert.equal(await shown('return document.body.textContent.includes("could not be changed");'), false, "The page calls it a failure");
    await turn(true);
  });
} finally { await app.finish(); }
