// A calendar account on a test server in a container of this computer, for the requests to the Assistant: an event that
// was changed on both sides, and an account whose events are all gone. Other online calendars are never touched: with
// one connected it does not start.
import { LiveApp } from "./live-app.mjs";
import { leftOver, startDavServer } from "./dav-server.mjs";
import { hold } from "./stand-in.mjs";

const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Calendar", name: "Calendar" });
app.target = null;
const rpc = (method, params) => app.rpc(method, params);
const soon = (hour) => { const day = new Date(); day.setDate(day.getDate() + 3); day.setHours(hour, 0, 0, 0); return day.toISOString().replace(/[-:]|\.\d+/gu, ""); };
const event = (uid, title, hour) => ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Another program//EN", "BEGIN:VEVENT", `UID:${uid}`, `DTSTAMP:${soon(1)}`, `DTSTART:${soon(hour)}`, `DTEND:${soon(hour + 1)}`, `SUMMARY:${title}`, "END:VEVENT", "END:VCALENDAR"];
const remove = async (accountId) => {
  const { unsent } = await rpc("AccountRpc.accountRemoval", { accountId }).catch(() => ({ unsent: { count: 0, unknown: [] } }));
  return rpc("AccountRpc.removeAccount", { accountId, ...(unsent.unknown.length ? { loseUnsent: "unknown" } : unsent.count ? { loseUnsent: unsent.count } : {}) });
};
const sync = () => rpc("CalendarRpc.syncNow");

try {
  for (const { id } of (await rpc("AccountRpc.listAccounts")).filter(leftOver)) await remove(id);
  if ((await rpc("AccountRpc.listAccounts")).some((item) => item.services?.calendar?.enabled)) throw new Error("Another online calendar is connected here, and Sync would reach it too");
  const dav = await startDavServer({ users: ["anna"] });
  app.cleanup(() => dav.close());
  const { events } = dav.users.anna;
  const names = Array.from({ length: 14 }, (_, index) => `Rehearsal ${index + 1}`);
  const fill = async () => { for (const [index, name] of names.entries()) if (!(await events.find(`SUMMARY:${name}\r`))) await events.put(`rehearsal-${index}-${Date.now()}`, event(`rehearsal-${index}-${Date.now()}`, name, 8 + (index % 10))); };
  await fill();
  const account = await rpc("AccountRpc.addAccount", dav.users.anna.account);
  app.cleanup(() => remove(account.id));
  await sync();
  const calendar = await app.until(async () => (await rpc("CalendarRpc.listCalendars")).find((item) => item.accountId === account.id), "The account's calendar did not appear", 60_000);
  const here = async (title) => (await rpc("CalendarRpc.searchEvents", { query: title })).find((item) => item.calendarId === calendar.id && item.title === title);
  let round = 0;
  await hold({
    changed: async () => {
      round += 1;
      const title = `Swimming ${round}`, uid = `swimming-${round}-${Date.now()}`;
      const href = await events.put(uid, event(uid, title, 7));
      await sync();
      const found = await app.until(() => here(title), `${title} did not come from the account`, 60_000);
      await events.edit(href, `SUMMARY:${title}`, `SUMMARY:${title} with Ana`);
      await rpc("CalendarRpc.updateEvent", { eventId: found.id, patch: { title: `${title} with Bob` }, notifyAttendees: "none" });
      await sync();
      await app.until(async () => (await rpc("CalendarRpc.listConflicts")).length, "Calendar does not ask", 60_000);
    },
    gone: async () => {
      await fill();
      await sync();
      await app.until(() => here(names.at(-1)), "The events did not come from the account", 60_000);
      for (const item of await events.all()) await events.remove(item.href);
      await sync();
      await app.until(async () => (await rpc("CalendarRpc.listSyncQuestions")).length, "Calendar does not ask", 60_000);
    },
  });
} finally { await app.finish(); }
