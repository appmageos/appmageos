// A date is typed into a date field after a click into it, and chosen in the small calendar from the sign at its end.
// Run: just test-app-script <instance> <uid> calendar/tests/live/date-field.live.mjs
import { setTimeout as sleep } from "node:timers/promises";
import { LiveApp } from "./live-app.mjs";

const FIELD = "#event-start-date", app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Calendar", name: "Calendar" });
const page = async (code) => (await app.look(app.target.controllerInstanceId, [{ action: "eval", code }]))[0];
const value = () => page(`return document.querySelector("${FIELD}").value;`);
const keys = async (...steps) => { app.used.real += 1; await app.hands.do(steps); };
const changes = (from) => app.until(async () => { const now = await value(); return now && now !== from; }, "No day was chosen", 5000);
const becomes = (day) => app.until(async () => (await value()) === day, `The field does not say ${day}`, 5000);
const click = (at) => app.person([{ action: "click", selector: FIELD, ...(at && { at }) }]);
/** 2027-01-03 as this field takes it: its parts in its own order, with a slash after each. */
const typed = async (day) => {
  const [year, month, date] = day.split("-"), parts = { year, month, day: date };
  return (await page("return new Intl.DateTimeFormat().formatToParts(new Date()).map((part) => part.type);")).filter((part) => parts[part]).map((part) => parts[part]).join("/");
};

try {
  await app.openFromLauncher();
  await app.test("A date is typed after a click into the field", { job: "create-event", way: "person" }, async () => {
    await app.person([{ action: "click", selector: "#btn-sidebar-new-event" }, { action: "wait", selector: FIELD, state: "visible" }]);
    await sleep(600);
    await click([25, 15]);
    await keys({ wait: 0.5 }, { text: await typed("2027-01-03") });
    await becomes("2027-01-03");
  });
  await app.test("The sign at its end opens the calendar, and another day is chosen there with the keyboard", { job: "create-event", way: "person" }, async () => {
    const [width, height] = await page(`const at = document.querySelector("${FIELD}").getBoundingClientRect(); return [at.width, at.height];`);
    await click([width - 14, height / 2]);
    await keys({ wait: 0.8 }, { key: "Left" }, { key: "Space" }, { wait: 0.3 });
    await changes("2027-01-03");
    await keys({ key: "Escape" });
  });
  await app.test("Alt and the down arrow open it too", { job: "create-event", way: "person" }, async () => {
    const before = await value();
    await click([25, 15]);
    await keys({ wait: 0.4 }, { key: "Alt+Down" }, { wait: 0.8 }, { key: "Left" }, { key: "Space" }, { wait: 0.3 });
    await changes(before);
  });
} finally { await app.finish(); }
