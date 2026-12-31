// Print Queue, every job as a person does it, on a printer that this run adds: it leads nowhere and is paused, so no
// paper is used, and no other printer or job is touched. Results are read from the print system itself.
// Pausing a printer needs an administrator's password: a script never types it, so there the question and the way back
// are tried. The rest: just test-print-queue-live <instance> <uid> administrator, with a person.
// Run: just test-apps-live --instance <n> --app org.appmage.PrintQueue
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { rm, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { LiveApp } from "./live-app.mjs";

const exec = promisify(execFile);
const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.PrintQueue", name: "Print Queue" });
const run = async (...argv) => (await exec(argv[0], argv.slice(1), { env: { ...process.env, LC_ALL: "C" }, timeout: 20_000 })).stdout;
const word = `live${Date.now().toString(36)}`, printer = `appmage-${word}`, page = `/tmp/${printer}.txt`;
const person = (await run("id", "-un", app.uid)).trim();
const print = async (title) => /request id is (\S+)/u.exec(await run("runuser", "-u", person, "--", "lp", "-d", printer, "-t", title, page))[1];
const listed = async (which) => (await run("lpstat", "-W", which, "-o", printer)).split("\n").map((line) => line.split(/\s+/u)[0]).filter(Boolean);
const waits = async (id) => (await listed("not-completed")).includes(id);
const paused = async () => /\bdisabled\b/u.test(await run("lpstat", "-p", printer));
const read = async (id) => { const now = await app.assistant("app.state.read", { id }); return now.value ?? now; };
const job = async (id) => (await read("print-queue.jobs")).jobs.find((item) => item.id === id);
const mine = async () => (await read("print-queue.printers")).printers.find((item) => item.name === printer);
const button = (command, key) => ({ action: "click", selector: `[data-command="print-queue.${command}"]${key ? `[data-focus-key="print-queue.${command.replace(/pause$|resume$/u, "")} ${key}"]` : ""}` });
const REFRESH = { action: "click", selector: '[data-command="print-queue.refresh"]:not(.peripheral-btn), [data-command="print-queue.refresh"]' };
const text = async () => (await app.person([{ action: "eval", code: 'return document.querySelector(".peripheral-app").innerText;' }]))[0];
const cancelled = async (id) => { await app.until(async () => !(await waits(id)), "The print system did not cancel it"); await app.until(async () => (await job(id))?.state === "cancelled", "The window does not show it as cancelled"); };
const refused = (command, input) => assert.rejects(app.assistant(command, input), `${command} took ${JSON.stringify(input)}`);

await writeFile(page, "Live check of Print Queue\n", { mode: 0o644 });
app.cleanup(() => rm(page, { force: true }));
app.cleanup(async () => { await run("cancel", "-a", "-x", printer).catch(() => {}); await run("lpadmin", "-x", printer); });
await run("lpadmin", "-p", printer, "-E", "-v", "socket://127.0.0.1:9");
await run("cupsdisable", printer);
const FIRST = `First ${word}`, SECOND = `Second ${word}`;
const first = await print(FIRST);

try {
  await app.test("See the printers and the jobs", { job: ["list-printers", "list-jobs"], way: "person" }, async () => {
    await app.openFromLauncher();
    await app.until(async () => { const all = await text(); return all.includes(printer) && all.includes(FIRST); }, "The printer and its job are not shown");
    assert.equal((await mine()).isPaused, true);
    assert.deepEqual([(await job(first)).title, (await job(first)).state, (await job(first)).owner], [FIRST, "waiting", person]);
  });
  let second;
  await app.test("Ask the print system again", { job: "refresh-queue", way: "person" }, async () => {
    second = await print(SECOND);
    await app.person([REFRESH]);
    await app.until(async () => (await text()).includes(SECOND), "The new job is not shown", 10_000);
  });
  await app.test("Cancel a job", { job: "cancel-job", way: "person" }, async () => {
    await app.person([button("job.cancel", first)]);
    await cancelled(first);
    assert.ok(await waits(second), "another job was cancelled too");
  });
  await app.test("Print a job again", { job: "print-job-again", way: "person" }, async () => {
    await app.person([button("job.retry", first)]);
    await app.until(() => waits(first), "The job does not wait again");
    await app.until(async () => (await job(first))?.state === "waiting", "The window does not show it as waiting");
  });

  await app.test("The Assistant lists, cancels and prints again", { job: ["list-printers", "list-jobs", "refresh-queue", "cancel-job", "print-job-again"], way: "assistant" }, async () => {
    assert.equal((await app.assistant("print-queue.refresh")).refreshed, true);
    assert.ok(await mine());
    await app.assistant("print-queue.job.cancel", { id: first });
    await cancelled(first);
    await app.assistant("print-queue.job.retry", { id: first });
    assert.ok(await waits(first));
  });

  await app.test("What isn't there or already ended is refused, and nothing changes", { job: ["list-printers", "list-jobs", "refresh-queue", "cancel-job", "print-job-again", "pause-printer", "resume-printer"], way: "failure" }, async () => {
    for (const bad of ["-a", "deskjet/bad", "no-such-printer"]) for (const what of ["pause", "resume"]) await refused(`print-queue.printer.${what}`, { printer: bad });
    for (const bad of ["--all", "no-such-job-1"]) for (const what of ["cancel", "retry"]) await refused(`print-queue.job.${what}`, { id: bad });
    await refused("print-queue.job.retry", { id: first });
    await refused("print-queue.refresh", { more: 1 });
    for (const id of ["print-queue.printers", "print-queue.jobs"]) await assert.rejects(app.assistant("app.state.read", { id, input: { more: 1 } }));
    assert.ok((await waits(first)) && (await waits(second)) && (await paused()));
  });

  await app.test("Closed and opened again, the printer and the jobs are there and can be used", { job: ["list-printers", "list-jobs", "refresh-queue", "cancel-job", "print-job-again"], way: "reopen" }, async () => {
    await app.close();
    await app.openFromLauncher();
    await app.until(async () => { const all = await text(); return all.includes(printer) && all.includes(FIRST) && all.includes(SECOND); }, "The printer and its jobs are not shown");
    await app.person([REFRESH, button("job.cancel", second)]);
    await cancelled(second);
    await app.person([button("job.retry", second)]);
    await app.until(() => waits(second), "The job does not wait again");
  });
  for (const way of ["person", "assistant", "reopen"]) app.notRun("Pause a printer and let it print again", { job: ["pause-printer", "resume-printer"], way }, "Asks for an administrator's password, which a script never types");
} finally { await app.finish(); }
