// A calendar account, by a person: an event that was changed on both sides, a change that the account refuses, and an
// account whose events are all gone. The account is on a test server in a container of this computer; between it and
// Calendar stands this script, so that a change can be refused. With another online calendar connected nothing is tried.
// Run: just test-app-script <instance> <uid> calendar/tests/live/online.live.mjs
import assert from "node:assert/strict";
import http from "node:http";
import { LiveApp } from "./live-app.mjs";
import { leftOver, startDavServer } from "./dav-server.mjs";

const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Calendar", name: "Calendar" });
const rpc = (method, params) => app.rpc(method.includes(".") ? method : `CalendarRpc.${method}`, params);
const click = (selector, more) => ({ action: "click", selector, ...more }), wait = (selector, state = "visible") => ({ action: "wait", selector, state, timeout: 30_000 }), rest = (ms) => ({ action: "sleep", ms });
const seen = async (code) => (await app.person([{ action: "eval", code }]))[0];
const soon = (hour) => { const day = new Date(); day.setDate(day.getDate() + 3); day.setHours(hour, 0, 0, 0); return day.toISOString().replace(/[-:]|\.\d+/gu, ""); };
const event = (uid, title, hour) => ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Another program//EN", "BEGIN:VEVENT", `UID:${uid}`, `DTSTAMP:${soon(1)}`, `DTSTART:${soon(hour)}`, `DTEND:${soon(hour + 1)}`, `SUMMARY:${title}`, "END:VEVENT", "END:VCALENDAR"];
const remove = async (accountId) => {
  const { unsent } = await rpc("AccountRpc.accountRemoval", { accountId }).catch(() => ({ unsent: { count: 0, unknown: [] } }));
  return rpc("AccountRpc.removeAccount", { accountId, ...(unsent.unknown.length ? { loseUnsent: "unknown" } : unsent.count ? { loseUnsent: unsent.count } : {}) });
};
const JOBS = ["read-conflicts", "resolve-conflict", "read-refused-changes", "retry-uploads", "read-sync-questions", "answer-sync-question"];

try {
  for (const { id } of (await rpc("AccountRpc.listAccounts")).filter(leftOver)) await remove(id);
  for (const way of ["person", "reopen"]) app.notRun("The meetings with a contact", { job: ["read-meetings-of-a-contact", "read-meetings-of-contacts"], way }, "Calendar has no page for it: only other apps and the Assistant ask");
  if ((await rpc("AccountRpc.listAccounts")).some((item) => item.services?.calendar?.enabled)) app.notRun("An online calendar", { job: JOBS, way: "person" }, "Another online calendar is connected here, and Sync would reach it too");
  else {
    const dav = await startDavServer({ users: ["anna"] }); app.cleanup(() => dav.close());
    const { events, account: given } = dav.users.anna, inner = new URL(given.config.serverUrl);
    let refuse = false;
    const between = http.createServer((request, response) => {
      if (refuse && request.method === "PUT") { request.resume(); response.writeHead(403); return void response.end(); }
      const on = http.request({ host: "127.0.0.1", port: inner.port, path: request.url, method: request.method, headers: request.headers }, (reply) => { response.writeHead(reply.statusCode, reply.headers); reply.pipe(response); });
      on.on("error", () => response.destroy()); request.pipe(on);
    });
    await new Promise((done) => { between.listen(0, "127.0.0.1", done); }); app.cleanup(() => { between.closeAllConnections(); between.close(); });
    const outer = new URL(inner); outer.port = between.address().port;
    const names = Array.from({ length: 14 }, (_, index) => `Rehearsal ${index + 1}`);
    const fill = async () => { for (const [index, name] of names.entries()) if (!(await events.find(`SUMMARY:${name}\r`))) await events.put(`rehearsal-${index}-${Date.now()}`, event(`rehearsal-${index}-${Date.now()}`, name, 8 + (index % 10))); };
    await fill();
    const account = await rpc("AccountRpc.addAccount", { ...given, credentials: { ...given.credentials, serverUrl: outer.href }, config: { ...given.config, serverUrl: outer.href } });
    app.cleanup(() => remove(account.id));
    const sync = () => rpc("syncNow");
    await sync();
    const calendar = await app.until(async () => (await rpc("listCalendars")).find((item) => item.accountId === account.id), "The account's calendar did not appear", 60_000);
    const here = async (title) => (await rpc("searchEvents", { query: title })).find((item) => item.calendarId === calendar.id && item.title === title);
    let round = 0;
    const comes = async (hour) => {
      round += 1; const title = `Swimming ${round}`, uid = `swimming-${round}-${Date.now()}`, href = await events.put(uid, event(uid, title, hour));
      await sync(); return { title, href, id: (await app.until(() => here(title), `${title} did not come from the account`, 60_000)).id };
    };
    const case_ = (name, job, run) => app.test(name, { job, way: "person", again: true }, run);

    await app.openFromLauncher();
    for (const [button, kept, words] of [["#btn-keep-mine", "with Bob", "one's own version is kept"], ["#btn-use-remote", "with Ana", "the account's version is kept"]]) {
      await case_(`Changed here and in the account: both are shown, and ${words}`, ["read-conflicts", "resolve-conflict"], async () => {
        const { title, href, id } = await comes(7);
        await events.edit(href, `SUMMARY:${title}`, `SUMMARY:${title} with Ana`);
        await rpc("updateEvent", { eventId: id, patch: { title: `${title} with Bob` }, notifyAttendees: "none" });
        await sync(); await app.until(async () => (await rpc("listConflicts")).length === 1, "Calendar does not ask", 60_000);
        await app.person([wait("#btn-conflicts"), click("#btn-conflicts"), wait(".calendar-conflict-modal-backdrop"), rest(500)]);
        const text = await seen('return document.querySelector(".calendar-conflict-modal-backdrop").textContent;');
        for (const other of ["with Ana", "with Bob"]) assert.ok(text.includes(`${title} ${other}`), `${other} is not shown`);
        await app.person([click(button), wait(".calendar-conflict-modal-backdrop", "absent")]);
        await app.until(async () => !(await rpc("listConflicts")).length, "It is still open");
        await sync(); await app.until(() => here(`${title} ${kept}`), "The other version is here", 30_000);
        await app.until(() => events.find(`SUMMARY:${title} ${kept}\r`), "The other version is in the account", 30_000);
      });
    }
    await case_("A change that the account refuses is said, and sent again", ["read-refused-changes", "retry-uploads"], async () => {
      const { title, id } = await comes(9);
      refuse = true;
      try {
        await rpc("updateEvent", { eventId: id, patch: { title: `${title} moved` }, notifyAttendees: "none" }); await sync();
        await app.until(async () => (await rpc("listFailedUploads")).length === 1, "The refusal is not kept", 60_000);
        await app.person([wait("#btn-uploads-retry")]);
      } finally { refuse = false; }
      await app.person([rest(500), click("#btn-uploads-retry"), wait("#btn-uploads-retry", "absent")]);
      await app.until(() => events.find(`SUMMARY:${title} moved\r`), "The change is not in the account", 30_000);
    });
    /** The events of this script that Calendar moved to a calendar of this computer. */
    const kept = async () => (await Promise.all(["Rehearsal", "Swimming"].map((query) => rpc("searchEvents", { query })))).flat().filter((item) => item.calendarId !== calendar.id && /^(?:Rehearsal \d+|Swimming \d+(?: with Ana| with Bob| moved)?)$/u.test(item.title));
    const tidy = async () => { for (const { id } of await kept()) await rpc("deleteEvent", { eventId: id }); };
    app.cleanup(async () => { await tidy(); assert.equal((await kept()).length, 0, "Events of this run are left"); });
    await case_("All events are gone in the account: they stay here until the person has said so", ["read-sync-questions", "answer-sync-question"], async () => {
      for (const choice of ["keep-here", "delete-here"]) {
        await fill(); await sync(); await app.until(() => here(names.at(-1)), "The events did not come from the account", 60_000);
        const others = (await events.all()).length - names.length;
        for (const item of await events.all()) await events.remove(item.href);
        await sync(); await app.until(async () => (await rpc("listSyncQuestions")).length === 1, "Calendar does not ask", 60_000);
        assert.ok(await here(names[0]), "They went without a question");
        await app.person([wait(`[data-sync-choice="${choice}"]`), rest(500), click(`[data-sync-choice="${choice}"]`), wait(`[data-sync-choice="${choice}"]`, "absent")]);
        await app.until(async () => !(await rpc("listSyncQuestions")).length, "It still asks");
        // Kept means: from now on in a calendar of this computer, which the account can't empty.
        await app.until(async () => !(await here(names[0])) && (await kept()).length === (choice === "keep-here" ? names.length + others : 0), "The answer was not followed", 30_000);
        await tidy();
        await sync();
      }
    });
    await app.again();
  }
} finally { await app.finish(); }
