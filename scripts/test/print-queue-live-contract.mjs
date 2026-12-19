// Installed live qualification. Invoked by just test-print-queue-live, never inline JS.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import assert from "node:assert/strict";
import { semanticResult } from "./appmage-live-lib.mjs";
import {closeOwnedAppFixture} from "./owned-app-fixture.mjs";

const exec = promisify(execFile);
const uid = process.argv[2];
if (!/^\d+$/.test(uid || "")) throw new Error("Explicit session UID required");

const instance = `print-queue-test-${crypto.randomUUID()}`;
const directory = await mkdtemp("/tmp/appmage-print-queue-test-");

async function cli(args) {
  try {
    const { stdout } = await exec("os-cfg", [...args, "--uid", uid], {
      timeout: 40000,
      maxBuffer: 1024 * 1024
    });
    return JSON.parse(stdout);
  } catch (cause) {
    let result;
    try {
      result = JSON.parse(cause.stdout);
    } catch {}
    const step = result?.results?.find((item) => item.ok === false);
    const error = new Error(step?.error || cause.stderr || cause.message || "os-cfg operation failed");
    error.code = step?.code || result?.code;
    error.stderr = cause.stderr;
    throw error;
  }
}

const rpc = (method, params = {}) =>
  cli([
    "rpc",
    "call",
    method,
    "--params-base64",
    Buffer.from(JSON.stringify(params)).toString("base64url")
  ]);

let target;
const outcomes = [];

async function diagnostic(code) {
  const file = `${directory}/fixture.js`;
  await writeFile(file, code);
  const result = await cli(["ui", "eval", file, "--surface", target.controllerInstanceId]);
  if (!result?.results) return result;
  assert.equal(result.ok, true);
  assert.equal(result.generation, target.generation);
  assert.equal(result.results?.[0]?.ok, true);
  return result.results[0].value;
}

try {
  await rpc("DesktopAppRegistryRpc.launchApp", {
    id: "org.appmage.PrintQueue",
    startupIntent: "new",
    windowInstanceId: instance
  });

  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    const matches = (await cli(["ui", "surfaces"])).filter(
      (item) => item.appId === "org.appmage.PrintQueue" && item.windowInstanceId === instance
    );
    assert.ok(matches.length <= 1, "AMBIGUOUS_TARGET: fixture print-queue");
    if (matches[0]?.readinessPhase === "ready") {
      target = Object.fromEntries(
        [
          "appId",
          "surfaceKind",
          "windowInstanceId",
          "controllerInstanceId",
          "generation",
          "surface"
        ].map((key) => [key, matches[0][key]])
      );
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  assert.ok(target, "Print Queue must become operationally ready");

  async function command(id, value = {}) {
    let response;
    try {
      response = await cli([
        "ui",
        "semantic",
        JSON.stringify(target),
        "command",
        id,
        "--value",
        JSON.stringify(value)
      ]);
    } catch (error) {
      error.message = `${id}: ${error.message}`;
      throw error;
    }
    const unwrapped = semanticResult(response, target, id);
    outcomes.push({ id, verified: unwrapped.verification });
    return unwrapped.data;
  }

  const read = async (id) => (await command("app.state.read", { id })).value;

  // 1. Assert human UI bindings via file-based eval: page buttons are bound commands; Refresh is the title bar's (TASK-725)
  const boundCommands = await diagnostic(`
    return Array.from(document.querySelectorAll('[data-agent-command-bound="true"], .oas-tb-item[data-command]')).map(el => el.dataset.command);
  `);
  assert.ok(Array.isArray(boundCommands), "Live DOM bound commands must be an array");
  assert.ok(boundCommands.includes("print-queue.refresh"), "Refresh button must be in the live title bar");

  // 2. Test human click parity on refresh button with verified domain event transition and query readback
  const clicked = await diagnostic(`
    const matches = Object.values(app?.layoutEngine?.componentManager?.componentInstances || {})
      .filter(item => item.constructor?.name === 'OsPrintQueueApp');
    if (matches.length !== 1) throw new Error('TARGET_NOT_READY: Expected exactly one OsPrintQueueApp instance');
    const printApp = matches[0];
    const btn = document.querySelector('.oas-tb-item[data-command="print-queue.refresh"]');
    if (!btn) throw new Error('Missing refresh button in live DOM');
    if (!printApp?.model?.subscribe) throw new Error('TARGET_NOT_READY: PrintQueue model unavailable');

    const refreshPromise = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        unsubscribe();
        reject(new Error('Timeout waiting for print-queue refresh domain event'));
      }, 5000);
      const unsubscribe = printApp.model.subscribe((event) => {
        if (event?.type === 'refresh') {
          clearTimeout(timeout);
          unsubscribe();
          resolve(event.state);
        }
      });
    });

    btn.click();
    const settledState = await refreshPromise;
    if (!settledState?.queries?.notCompleted?.ok && !settledState?.queries?.completed?.ok) {
      throw new Error('CUPS refresh failed during human button click');
    }
    return { ok: true, queries: settledState.queries };
  `);
  assert.equal(clicked.ok, true, "Human refresh button must trigger and settle with valid CUPS query flags");

  // 3. Initial State Reads (Read-only, no physical mutation of discovered printers)
  const initialState = await read("print-queue.state");
  assert.ok(initialState, "Print Queue state must be readable");
  assert.equal(typeof initialState.printerCount, "number");
  assert.equal(typeof initialState.jobCount, "number");

  const printersState = await read("print-queue.printers");
  assert.ok(Array.isArray(printersState.printers), "Printers list must be an array");

  const jobsState = await read("print-queue.jobs");
  assert.ok(Array.isArray(jobsState.jobs), "Jobs list must be an array");

  // 4. Refresh Command (Safe read-only refresh from CUPS)
  const refreshResult = await command("print-queue.refresh", {});
  assert.equal(refreshResult.refreshed, true, "Refresh must complete successfully");

  // 5. Negative validation: ensure command option shaped and invalid inputs are rejected
  await assert.rejects(
    command("print-queue.printer.pause", { printer: "-a" }),
    (error) => error.code === "INVALID_COMMAND_INPUT" || /invalid/i.test(error.message)
  );
  await assert.rejects(
    command("print-queue.printer.pause", { printer: "deskjet/bad" }),
    (error) => error.code === "INVALID_COMMAND_INPUT" || /invalid/i.test(error.message)
  );
  await assert.rejects(
    command("print-queue.printer.pause", { printer: "nonexistent-printer-fixture" }),
    (error) => error.code === "INVALID_COMMAND_INPUT" || /invalid/i.test(error.message)
  );
  await assert.rejects(
    command("print-queue.job.cancel", { id: "--all" }),
    (error) => error.code === "INVALID_COMMAND_INPUT" || /invalid/i.test(error.message)
  );
  await assert.rejects(
    command("print-queue.job.cancel", { id: "nonexistent-job-fixture" }),
    (error) => error.code === "INVALID_COMMAND_INPUT" || /invalid/i.test(error.message)
  );
  await assert.rejects(
    command("print-queue.job.retry", { id: "--all" }),
    (error) => error.code === "INVALID_COMMAND_INPUT" || /invalid/i.test(error.message)
  );

  // 6. Stale target / generation rejection test
  await assert.rejects(
    cli([
      "ui",
      "semantic",
      JSON.stringify({ ...target, generation: target.generation + 999 }),
      "command",
      "print-queue.refresh"
    ]),
    (error) => /generation changed/i.test(error.message || "") || /generation changed/i.test(error.stderr || "")
  );
} finally {
  await closeOwnedAppFixture({appId:"org.appmage.PrintQueue",windowInstanceId:instance,
    listWindows:()=>rpc("DesktopWindowRpc.listWindows"),surfaces:()=>cli(["ui","surfaces"]),rpc});
  await rm(directory, { recursive: true, force: true });
}

// Emitted strictly after cleanup confirmation
process.stdout.write(
  `${JSON.stringify({
    ok: true,
    target,
    cleanup: true,
    commandsTested: outcomes.length,
    verifiedCommands: outcomes.filter((o) => o.verified?.passed).length,
    scope: "isolated print-queue inspection, file-based eval, bounded state waits, negative option guards, generation mismatch rejection, and confirmed post-cleanup teardown"
  })}\n`
);
