// Live contract of Print Queue: `just test-print-queue-live <instance> <uid> [administrator]`, run as root on the machine.
// It adds one printer of its own that leads nowhere and is paused, so no paper is used and no other printer or job is
// touched. Results are read from the print system itself (lpstat), not from the window.
import assert from "node:assert/strict";
import { writeFile, rm } from "node:fs/promises";
import { exec, openOwnedWindow, qualified, until } from "./live-contract-window.mjs";

export const JOBS = Object.freeze(["list-printers", "list-jobs", "refresh-queue", "cancel-job", "print-job-again"]);
export const ADMINISTRATOR_JOBS = Object.freeze(["pause-printer", "resume-printer"]);

const [, , uid, mode] = process.argv, administrator = mode === "administrator";
assert.ok(!mode || administrator, "The third argument can only be administrator");
const printer = `appmage-live-${crypto.randomUUID().slice(0, 8)}`, title = `Live check ${printer.slice(-8)}`, page = `/tmp/${printer}.txt`;
const run = async (...argv) => (await exec(argv[0], argv.slice(1), { env: { ...process.env, LC_ALL: "C" }, timeout: 20_000 })).stdout;
const listed = async which => (await run("lpstat", "-W", which, "-o", printer)).split("\n").map(line => line.split(/\s+/u)[0]).filter(Boolean);
const isPaused = async () => /\bdisabled\b/u.test(await run("lpstat", "-p", printer));
const app = await openOwnedWindow({ appId: "org.appmage.PrintQueue", uid });
let added = false;

await qualified({
  app: "print-queue",
  async work(done) {
    const person = (await run("id", "-un", uid)).trim();
    await run("lpadmin", "-p", printer, "-E", "-v", "socket://127.0.0.1:9");
    added = true;
    await run("cupsdisable", printer);
    await writeFile(page, "Live check of Print Queue\n", { mode: 0o644, flag: "wx" });
    const id = /request id is (\S+)/u.exec(await run("runuser", "-u", person, "--", "lp", "-d", printer, "-t", title, page))[1];
    await app.open();

    assert.equal((await app.command("print-queue.refresh")).refreshed, true);
    await app.press("print-queue.refresh");
    done("refresh-queue");
    const mine = (await app.read("print-queue.printers")).printers.find(item => item.name === printer);
    assert.equal(mine?.isPaused, true, "the new printer is listed, and as paused");
    done("list-printers");
    const job = async () => (await app.read("print-queue.jobs")).jobs.find(item => item.id === id);
    const shown = await job();
    assert.deepEqual([shown?.title, shown?.state, shown?.owner], [title, "waiting", person]);
    done("list-jobs");

    if (administrator) {
      // Somebody answers the administrator's question in the window; the command may answer before that.
      await app.command("print-queue.job.cancel", { id });
      for (const [command, paused, name] of [["resume", false, "resume-printer"], ["pause", true, "pause-printer"]]) {
        process.stderr.write(`Waiting for an administrator's answer in Print Queue: ${name}\n`);
        await app.command(`print-queue.printer.${command}`, { printer });
        await until(async () => await isPaused() === paused, `the print system to ${name}`, { timeout: 180_000, every: 1000 });
        await until(async () => (await app.read("print-queue.printers")).printers.find(item => item.name === printer)?.isPaused === paused, "the window to show it");
        done(name);
      }
      return;
    }

    await app.refused("print-queue.job.retry", { id }, "CONTROL_NOT_ACTIONABLE");
    await app.press("print-queue.job.cancel", `print-queue.job.cancel ${id}`);
    await until(async () => (await listed("completed")).includes(id) && !(await listed("not-completed")).includes(id), "the print system to cancel the job");
    await until(async () => (await job())?.state === "cancelled", "the window to show the cancelled job");
    await app.refused("print-queue.job.cancel", { id }, "CONTROL_NOT_ACTIONABLE");
    assert.equal((await app.command("print-queue.job.retry", { id })).retried, true);
    assert.ok((await listed("not-completed")).includes(id), "the job waits again");
    done("print-job-again");
    assert.equal((await app.command("print-queue.job.cancel", { id })).cancelled, true);
    assert.ok(!(await listed("not-completed")).includes(id));
    done("cancel-job");

    for (const bad of ["-a", "deskjet/bad", "no-such-printer"]) await app.refused("print-queue.printer.pause", { printer: bad }, "INVALID_COMMAND_INPUT");
    for (const bad of ["--all", "no-such-job-1"]) await app.refused("print-queue.job.cancel", { id: bad }, "INVALID_COMMAND_INPUT");
    await app.staleRefused("print-queue.refresh");
  },
  cleanup: [
    ["close the window", () => app.close()],
    ["remove the printer and its jobs", async () => { if (added) { await run("cancel", "-a", "-x", printer).catch(() => {}); await run("lpadmin", "-x", printer); } }],
    ["remove the page", () => rm(page, { force: true })]
  ]
});
