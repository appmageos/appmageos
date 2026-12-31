import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";

const ME = os.userInfo().username; // one's own job needs nobody's approval

let SystemRpc = null;
let getRpcMethods = null;
try {
  const rpcModule = await import("../../system-ui-server/src/server/rpc/SystemRpc.js.transpiled.mjs");
  SystemRpc = rpcModule.default || rpcModule.SystemRpc;
  const kit = await import("../../user-session-server/src/runtime-kit/index.js");
  getRpcMethods = kit.getRpcMethods;
} catch {
  // SystemRpc uses TC39 Stage-3 decorators (@rpcMethod) which standard Node ESM loader rejects without transpilation
}

test("Print Queue printer inspection parses exact CUPS destination and default state", { skip: !SystemRpc }, async () => {
  const rpc = Object.create(SystemRpc.prototype);
  const calls = [];
  rpc._execFile = async (program, args) => {
    calls.push([program, args]);
    return "printer office is idle.  enabled since Mon\nprinter lab disabled since Tue\nsystem default destination: office\n";
  };
  assert.deepEqual(await rpc.getPrinters(), [
    { name: "office", state: "is idle.  enabled since Mon", status: "ready", isDefault: true },
    { name: "lab", state: "disabled since Tue", status: "paused", isDefault: false }
  ]);
  assert.deepEqual(calls, [["lpstat", ["-p", "-d"]]]);
});

test("the print system is always asked in English, so that its answer is understood in every system language", { skip: !SystemRpc }, async () => {
  const rpc = Object.create(SystemRpc.prototype), before = process.env.LC_ALL;
  process.env.LC_ALL = "es_ES.UTF-8";
  try {
    // As lpstat: it answers in the language it was started with.
    const lpstat = `case "$LC_ALL:$LANGUAGE" in C*:C) echo "printer office now printing office-1.  enabled since Mon";; *) echo "la impresora office está inactiva";; esac`;
    const run = SystemRpc.prototype._execFile;
    rpc._execFile = () => run.call(rpc, "sh", ["-c", lpstat]);
    assert.deepEqual((await rpc.getPrinters()).map(({ name, status }) => [name, status]), [["office", "printing"]]);
  } finally { if (before === undefined) delete process.env.LC_ALL; else process.env.LC_ALL = before; }
});

test("Print Queue job inspection uses valid CUPS filters and labels nonterminal query categories", { skip: !SystemRpc }, async () => {
  const rpc = Object.create(SystemRpc.prototype);
  const calls = [];
  rpc._execFile = async (program, args) => {
    calls.push([program, args]);
    return args[1] === "not-completed"
      ? "office-42 alice 1024 Mon 16 Sep 2026\nlab-3 bob 0 Tue 17 Sep 2026\n"
      : "old-2 alice 2048 Sun 15 Sep 2026\nlab-3 bob 0 Tue 17 Sep 2026\n";
  };
  assert.deepEqual(await rpc.getPrintJobs(), [
    { id: "office-42", printer: "office", owner: "alice", size: 1024, submitted: "Mon 16 Sep 2026", queueState: "not-completed" },
    { id: "lab-3", printer: "lab", owner: "bob", size: 0, submitted: "Tue 17 Sep 2026", queueState: "ambiguous" },
    { id: "old-2", printer: "old", owner: "alice", size: 2048, submitted: "Sun 15 Sep 2026", queueState: "completed" }
  ]);
  assert.deepEqual(calls, [["lpstat", ["-W", "not-completed", "-o"]], ["lpstat", ["-W", "completed", "-o"]]]);
});

test("structured Print Queue snapshot exposes failed CUPS query instead of false empty-queue success", { skip: !SystemRpc }, async () => {
  const rpc = Object.create(SystemRpc.prototype);
  rpc._execFile = async (_program, args) => {
    if (args[1] === "not-completed") throw new Error("CUPS scheduler unavailable");
    return "old-2 alice 2048 Sun 15 Sep 2026\n";
  };
  assert.deepEqual(await rpc.getPrintJobSnapshot(), {
    queries: { notCompleted: { ok: false }, completed: { ok: true } },
    jobs: [{ id: "old-2", printer: "old", owner: "alice", size: 2048, submitted: "Sun 15 Sep 2026", queueState: "completed" }]
  });
});

test("structured CUPS snapshot remains a validated RPC with focused app ownership metadata", { skip: !SystemRpc }, () => {
  new SystemRpc({}, {});
  const metadata = getRpcMethods(SystemRpc).get("getPrintJobSnapshot");
  assert.deepEqual(metadata.ownerApps, ["org.appmage.PrintQueue", "org.appmage.Settings"]);
  assert.equal(metadata.schema.safeParse({}).success, true);
  assert.equal(metadata.schema.safeParse({ unexpected: true }).success, true, "the existing optional empty-object schema is not replaced by agent metadata");
});

test("CUPS mutation schemas reject command-option targets while retaining ordinary and Unicode names", { skip: !SystemRpc }, () => {
  new SystemRpc({}, {});
  const methods = getRpcMethods(SystemRpc);
  for (const name of ["cancelPrintJob", "retryPrintJob"]) {
    const schema = methods.get(name).schema;
    assert.equal(schema.safeParse({ id: "office-42" }).success, true);
    assert.equal(schema.safeParse({ id: "équipe-7" }).success, true);
    for (const id of ["-a", "--help", "office", "office/42", "office 42", "office-42\n"]) {
      assert.equal(schema.safeParse({ id }).success, false, `${name} admitted unsafe/non-job ID ${JSON.stringify(id)}`);
    }
  }
  const paused = methods.get("setPrinterPaused").schema;
  assert.equal(paused.safeParse({ printer: "office", paused: true }).success, true);
  assert.equal(paused.safeParse({ printer: "équipe", paused: false }).success, true);
  for (const printer of ["-a", "--help", "office/lab", "office lab", "office\n"]) {
    assert.equal(paused.safeParse({ printer, paused: true }).success, false, `unsafe destination ${JSON.stringify(printer)}`);
  }
});

test("cancel one observed CUPS job and verify it is no longer in the not-completed category", { skip: !SystemRpc }, async () => {
  const rpc = Object.create(SystemRpc.prototype);
  let active = true;
  const calls = [];
  rpc._execFile = async (program, args) => {
    calls.push([program, args]);
    if (program === "cancel") { assert.deepEqual(args, ["office-42"]); active = false; return ""; }
    if (args[1] === "not-completed") return active ? `office-42 ${ME} 1024 Mon 16 Sep 2026\n` : "";
    return active ? "" : `office-42 ${ME} 1024 Mon 16 Sep 2026\n`;
  };
  const before = await rpc.getPrintJobSnapshot();
  assert.equal(before.queries.notCompleted.ok, true);
  assert.equal(before.jobs.find(job => job.id === "office-42")?.queueState, "not-completed");
  assert.deepEqual(await rpc.cancelPrintJob({ id: "office-42" }), { success: true });
  const after = await rpc.getPrintJobSnapshot();
  assert.equal(after.queries.notCompleted.ok, true);
  assert.equal(after.jobs.some(job => job.id === "office-42" && job.queueState === "not-completed"), false);
  assert.equal(calls.some(([program, args]) => program === "cancel" && args[0] === "office-42"), true);
});

test("retry one retained CUPS job and verify the exact ID through a successful active-job query", { skip: !SystemRpc }, async () => {
  const rpc = Object.create(SystemRpc.prototype);
  let restarted = false;
  rpc._execFile = async (program, args) => {
    if (program === "lp") {
      assert.deepEqual(args, ["-i", "office-42", "-H", "restart"]);
      restarted = true;
      return "";
    }
    assert.equal(program, "lpstat");
    if (args[1] === "not-completed") return restarted ? `office-42 ${ME} 1024 Mon 16 Sep 2026\n` : "";
    return restarted ? "" : `office-42 ${ME} 1024 Mon 16 Sep 2026\n`;
  };
  assert.deepEqual(await rpc.retryPrintJob({ id: "office-42" }), { success: true });
  const after = await rpc.getPrintJobSnapshot();
  assert.equal(after.queries.notCompleted.ok, true);
  assert.equal(after.jobs.find(job => job.id === "office-42")?.queueState, "not-completed");
});

test("an administrator pauses and resumes one observed CUPS destination with positive state read-back", { skip: !SystemRpc }, async () => {
  const rpc = Object.create(SystemRpc.prototype);
  let paused = false;
  rpc.appServer = { getService: async (name) => name === "OSElevationService" ? { verifyElevationToken: (token) => token === "OPEN" } : {
    run: async ([verb, payload]) => {
      assert.equal(verb, "printer-manage");
      const { action, name } = JSON.parse(payload);
      assert.equal(name, "office");
      paused = { pause: true, resume: false }[action];
    },
  } };
  rpc._execFile = async (program) => {
    assert.equal(program, "lpstat");
    return `printer office ${paused ? "disabled" : "is idle. enabled"} since Mon\nsystem default destination: office\n`;
  };
  const approved = { elevationToken: "OPEN" };
  await assert.rejects(rpc.setPrinterPaused({ printer: "office", paused: true }), { code: "ADMIN_REQUIRED" });
  assert.match((await rpc.getPrinters())[0].state, /enabled/u);
  assert.deepEqual(await rpc.setPrinterPaused({ printer: "office", paused: true }, approved), { success: true });
  assert.match((await rpc.getPrinters())[0].state, /disabled/u);
  assert.deepEqual(await rpc.setPrinterPaused({ printer: "office", paused: false }, approved), { success: true });
  assert.match((await rpc.getPrinters())[0].state, /enabled/u);
});

// =============================================================================
// Client Component & Feature Contract Tests
// =============================================================================

import { OsPrintQueueApp } from "../src/client/components/OsPrintQueueApp.js";
import { PrintQueueModel } from "../src/client/PrintQueueModel.js";
import {printQueueComponent, commandsForModel, destroyPrintQueueComponent} from "./helpers/print-queue-component-fixture.js";

function createMockPrintQueueApp() {
  let paused = false;
  const model = new PrintQueueModel({
    printers: [
      { name: "office-printer", state: "is idle. enabled", isDefault: true }
    ],
    jobs: [
      { id: "office-printer-101", printer: "office-printer", owner: "alice", submitted: "Mon 10:00", queueState: "not-completed" }
    ],
    delegate: {
      onPausePrinter: async (printer, p) => { paused = p; },
      onRefresh: async () => ({
        printers: [{ name: "office-printer", state: paused ? "disabled (paused)" : "is idle. enabled", isDefault: true }]
      })
    }
  });
  const app = printQueueComponent(model);
  app.commands = app.applicationContract;
  app.config = {};
  app._agentCommandCleanups = [];
  app._agentMenuCommandCleanups = [];
  app._agentTabCommandCleanups = [];
  app._componentHotkeys = new Set();
  app._boundHotkeys = new Map();
  app._rdsHandlers = new Map();
  app._commandBindings = new Map();
  app._agentControlCleanups = new Map();
  app._agentControlElements = new Map();
  app.root = {
    replaceChildren: () => {},
    append: () => {},
    appendChild: () => {},
    querySelector: () => null
  };
  return app;
}

test("component fields describe all 5 commands and 3 states with strict schemas", () => {
  const domain = new PrintQueueModel();
  const registry = commandsForModel(domain);
  const description = registry.describe();

  assert.equal(description.schemaVersion, 1);
  const commandIds = description.commands.map(c => c.id).sort();
  assert.deepEqual(commandIds, [
    "print-queue.job.cancel",
    "print-queue.job.retry",
    "print-queue.printer.pause",
    "print-queue.printer.resume",
    "print-queue.refresh"
  ]);

  const stateIds = description.states.map(s => s.id).sort();
  assert.deepEqual(stateIds, [
    "print-queue.jobs",
    "print-queue.printers",
    "print-queue.state"
  ]);

  // Command schemas
  const pauseCmd = description.commands.find(c => c.id === "print-queue.printer.pause");
  assert.equal(pauseCmd.inputSchema.type, "object");
  assert.deepEqual(pauseCmd.inputSchema.required, ["printer"]);
  assert.equal(pauseCmd.inputSchema.additionalProperties, false);
  assert.equal(pauseCmd.verification, true);

  const cancelCmd = description.commands.find(c => c.id === "print-queue.job.cancel");
  assert.equal(cancelCmd.inputSchema.type, "object");
  assert.deepEqual(cancelCmd.inputSchema.required, ["id"]);
  assert.equal(cancelCmd.inputSchema.additionalProperties, false);
  assert.equal(cancelCmd.verification, true);
});

test("semantic summaries are bounded without truncating the human model or hiding total counts",()=> {
  const model=new PrintQueueModel({printers:Array.from({length:150},(_,i)=>({name:`printer-${i}`})),
    jobs:Array.from({length:160},(_,i)=>({id:`printer-${i}-1`}))});
  const commands=commandsForModel(model);
  const state=commands.read("print-queue.state").value;
  assert.equal(state.printers.length,128);assert.equal(state.jobs.length,128);
  assert.equal(state.printerCount,150);assert.equal(state.jobCount,160);assert.equal(state.truncated,true);
  assert.equal(commands.read("print-queue.printers").value.total,150);
  assert.equal(commands.read("print-queue.jobs").value.total,160);
  assert.equal(model.printers.length,150);assert.equal(model.jobs.length,160);
  commands.destroy();
});

test("PrintQueue states read synchronously and notify subscribers on changes", () => {
  const domain = new PrintQueueModel({
    printers: [
      { name: "lab-printer", state: "is idle. enabled", isDefault: false }
    ],
    jobs: [
      { id: "lab-printer-5", printer: "lab-printer", owner: "bob", submitted: "Tue 11:00", queueState: "not-completed" }
    ]
  });
  const registry = commandsForModel(domain);

  const state = registry.read("print-queue.state").value;
  assert.equal(state.printerCount, 1);
  assert.equal(state.jobCount, 1);
  assert.equal(state.printers[0].name, "lab-printer");
  assert.equal(state.jobs[0].id, "lab-printer-5");

  const printers = registry.read("print-queue.printers").value;
  assert.equal(printers.printers.length, 1);
  assert.equal(printers.printers[0].isPaused, false);

  const jobs = registry.read("print-queue.jobs").value;
  assert.equal(jobs.jobs.length, 1);
  assert.equal(jobs.jobs[0].id, "lab-printer-5");
});

test("print-queue.printer.pause and resume control destination state and reject unsafe targets", async () => {
  let lastPaused = null;
  let isPausedState = false;
  const domain = new PrintQueueModel({
    printers: [{ name: "deskjet", state: "is idle. enabled", isDefault: true }],
    delegate: {
      onPausePrinter: async (printer, paused) => {
        lastPaused = { printer, paused };
        isPausedState = paused;
      },
      onRefresh: async () => ({
        printers: [{ name: "deskjet", state: isPausedState ? "disabled (paused)" : "is idle. enabled", isDefault: true }]
      })
    }
  });
  const registry = commandsForModel(domain);

  // Pause printer
  const pauseOutcome = await registry.execute("print-queue.printer.pause", { printer: "deskjet" });
  assert.equal(pauseOutcome.verification.passed, true);
  assert.deepEqual(lastPaused, { printer: "deskjet", paused: true });
  assert.equal(domain.printers[0].isPaused, true);

  // Resume printer
  const resumeOutcome = await registry.execute("print-queue.printer.resume", { printer: "deskjet" });
  assert.equal(resumeOutcome.verification.passed, true);
  assert.deepEqual(lastPaused, { printer: "deskjet", paused: false });
  assert.equal(domain.printers[0].isPaused, false);

  // Rejects command option shaped target
  await assert.rejects(
    registry.execute("print-queue.printer.pause", { printer: "-a" }),
    error => error.code === "INVALID_COMMAND_INPUT"
  );
  await assert.rejects(
    registry.execute("print-queue.printer.pause", { printer: "deskjet/bad" }),
    error => error.code === "INVALID_COMMAND_INPUT"
  );

  // Rejects unknown printer target
  await assert.rejects(
    registry.execute("print-queue.printer.pause", { printer: "nonexistent" }),
    error => error.code === "INVALID_COMMAND_INPUT"
  );

  // Rejects unknown printer target even when printers list is empty
  const emptyDomain = new PrintQueueModel({ printers: [] });
  const emptyRegistry = commandsForModel(emptyDomain);
  await assert.rejects(
    emptyRegistry.execute("print-queue.printer.pause", { printer: "any-printer" }),
    error => error.code === "INVALID_COMMAND_INPUT"
  );
});

test("print-queue.job.cancel and retry execute with verification and reject unsafe targets", async () => {
  let cancelledJob = null;
  let retriedJob = null;
  let activeJobs = [
    { id: "office-42", printer: "office", owner: "alice", submitted: "Mon", queueState: "completed", state: "cancelled" }
  ];
  const domain = new PrintQueueModel({
    jobs: activeJobs,
    delegate: {
      onCancelJob: async (id) => {
        cancelledJob = id;
        activeJobs = activeJobs.filter(j => j.id !== id);
      },
      onRetryJob: async (id) => { retriedJob = id; activeJobs = activeJobs.map(j => ({ ...j, queueState: "not-completed", state: "waiting" })); },
      onRefresh: async () => ({ jobs: activeJobs })
    }
  });
  const registry = commandsForModel(domain);

  // Retry job
  const retryOutcome = await registry.execute("print-queue.job.retry", { id: "office-42" });
  assert.equal(retryOutcome.verification.passed, true);
  assert.equal(retriedJob, "office-42");

  // Cancel job
  const cancelOutcome = await registry.execute("print-queue.job.cancel", { id: "office-42" });
  assert.equal(cancelOutcome.verification.passed, true);
  assert.equal(cancelledJob, "office-42");
  assert.equal(domain.jobs.length, 0);

  // Rejects option shaped target
  await assert.rejects(
    registry.execute("print-queue.job.cancel", { id: "-a" }),
    error => error.code === "INVALID_COMMAND_INPUT"
  );
  await assert.rejects(
    registry.execute("print-queue.job.retry", { id: "--all" }),
    error => error.code === "INVALID_COMMAND_INPUT"
  );

  // Rejects unknown job target even when jobs list is empty
  const emptyJobDomain = new PrintQueueModel({ jobs: [] });
  const emptyJobRegistry = commandsForModel(emptyJobDomain);
  await assert.rejects(
    emptyJobRegistry.execute("print-queue.job.cancel", { id: "nonexistent-job-1" }),
    error => error.code === "INVALID_COMMAND_INPUT"
  );
});

test("print-queue.refresh pulls fresh queue snapshot", async () => {
  let refreshCalls = 0;
  const domain = new PrintQueueModel({
    delegate: {
      onRefresh: async () => {
        refreshCalls++;
        return {
          printers: [{ name: "laser", state: "idle", isDefault: true }],
          jobs: [{ id: "laser-1", printer: "laser", owner: "admin", submitted: "Now", queueState: "not-completed" }]
        };
      }
    }
  });
  const registry = commandsForModel(domain);

  const outcome = await registry.execute("print-queue.refresh", {});
  assert.equal(outcome.verification.passed, true);
  assert.equal(refreshCalls, 1);
  assert.equal(domain.printers.length, 1);
  assert.equal(domain.jobs.length, 1);
});

test("OsPrintQueueApp binds commands to DOM elements with shared executor", async () => {
  const app = createMockPrintQueueApp();
  const pauseBtn = {
    dataset: {},
    disabled: false,
    isConnected: true,
    addEventListener(event, handler) { this._handler = handler; },
    removeEventListener() { this._handler = null; },
    click() { this._handler?.({ preventDefault: () => {} }); }
  };

  app.bindCommand(pauseBtn, {
    commandId: "print-queue.printer.pause",
    input: { printer: "office-printer" }
  });

  assert.equal(pauseBtn.dataset.agentCommandBound, "true");
  assert.equal(pauseBtn.dataset.command, "print-queue.printer.pause");

  pauseBtn.click();
  await new Promise(r => setTimeout(r, 10));
  assert.equal(app.model.printers[0].isPaused, true);

  // Dynamic region release cleans bindings
  const container = { contains: (el) => el === pauseBtn };
  const released = app.releaseCommandBindings(container);
  assert.equal(released, 1);
  assert.equal(pauseBtn.dataset.agentCommandBound, undefined);
});

test("print-queue.refresh propagates delegate and CUPS failures instead of manufacturing empty success", async () => {
  const domain = new PrintQueueModel({
    delegate: {
      onRefresh: async () => {
        throw new Error("CUPS daemon down");
      }
    }
  });
  const registry = commandsForModel(domain);
  await assert.rejects(
    registry.execute("print-queue.refresh", {}),
    /CUPS daemon down/
  );
  assert.equal(domain.isLoading, false);
});

test("print-queue.job.cancel refuses to certify cancellation if active-jobs query failed", async () => {
  const domain = new PrintQueueModel({
    jobs: [{ id: "office-42", printer: "office", owner: "alice", submitted: "Mon", queueState: "not-completed" }],
    queries: { notCompleted: { ok: true }, completed: { ok: true } },
    delegate: {
      onCancelJob: async () => {},
      onRefresh: async () => ({
        // Target absent from returned jobs list, but active-job query was FAILED
        jobs: [],
        queries: { notCompleted: { ok: false }, completed: { ok: true } }
      })
    }
  });
  const registry = commandsForModel(domain);

  await assert.rejects(
    registry.execute("print-queue.job.cancel", { id: "office-42" }),
    /Cannot verify job cancellation: active jobs query failed/
  );
});

test("print-queue rejects mutations when delegates are absent", async () => {
  const domain = new PrintQueueModel({
    printers: [{ name: "deskjet", state: "idle", isDefault: true }],
    jobs: [{ id: "deskjet-1", printer: "deskjet", owner: "user", submitted: "Now", queueState: "not-completed" }]
  });
  const registry = commandsForModel(domain);

  await assert.rejects(
    registry.execute("print-queue.printer.pause", { printer: "deskjet" }),
    /Printer mutation delegate unavailable/
  );
  await assert.rejects(
    registry.execute("print-queue.job.cancel", { id: "deskjet-1" }),
    /Job cancellation delegate unavailable/
  );
});

test("failed refresh cannot advertise previous successful query flags as fresh human-event evidence", async () => {
  const domain = new PrintQueueModel({ jobs: [{ id: "owned-fixture-1" }], delegate: { onRefresh: async () => { throw new Error("offline"); } } });
  let settled;
  domain.subscribe(event => { if (event.type === "refresh") settled = event.state; });
  await assert.rejects(domain.refresh(), /offline/u);
  assert.equal(settled.isLoading, false);
  assert.equal(settled.lastRefreshError, "PRINT_QUEUE_REFRESH_FAILED");
  assert.equal(settled.queries.notCompleted.ok, false);
  assert.equal(settled.queries.completed.ok, false);
  assert.equal(settled.jobs[0].id, "owned-fixture-1", "failed refresh preserves visible previous rows as stale");
  domain.delegate.onRefresh = async () => ({ jobs: [], queries: { notCompleted: { ok: true }, completed: { ok: true } } });
  await domain.refresh();
  assert.equal(domain.getState().lastRefreshError, null);
  assert.equal(domain.getState().queries.notCompleted.ok, true);
});

test("shared lifecycle registers component commands once and releases model subscriptions", () => {
  const registered = new Set(), cleaned = new Set();
  const controller = { registerCommand(descriptor) {
    assert.equal(registered.has(descriptor.id), false, 'Duplicate command');
    registered.add(descriptor.id);
    return () => cleaned.add(descriptor.id);
  }};
  const app = printQueueComponent(new PrintQueueModel(), controller);
  assert.equal(registered.size, 7);
  assert.equal(app.initializeCapabilities(), app.applicationContract);
  assert.equal(registered.size, 7);
  const contract = app.applicationContract;
  destroyPrintQueueComponent(app);
  assert.equal(cleaned.size, 7);
  assert.equal(app.model.listeners.size, 0);
  assert.equal(contract.destroyed, true);
  assert.throws(() => app.readQueueState(), {code:'CONTRACT_CLOSED'});
});

// Refresh is the title bar's one action and runs print-queue.refresh; the in-page header is gone.
test("Print Queue's title bar: Refresh runs print-queue.refresh, and the bar fits at 1200 and 400 px in both directions", { timeout: 60_000 }, async (t) => {
  const { clickEveryTitlebarItem } = await import("../../system-ui-server/tests/helpers/titlebar-clicks.js");
  const { findChrome, measureTitlebar, layoutProblems } = await import("../../system-ui-server/tests/helpers/titlebar-layout.js");
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../src/client/components/OsPrintQueueApp.js", import.meta.url), "utf8");
  assert.ok(!source.includes("peripheral-head"), "the in-page header is gone");
  const app = printQueueComponent(new PrintQueueModel());
  try {
    const clicks = await clickEveryTitlebarItem(app);
    assert.deepEqual(clicks.map(c => [c.item, c.ran]), [["print-queue.refresh", ["print-queue.refresh", {}]]]);
    const chrome = await findChrome();
    if (!chrome) { t.skip("no headless Chrome"); return; }
    const stills = process.env.TITLEBAR_STILLS || null;
    const ltr = await measureTitlebar(chrome, app.titlebarSpec(), { appName: "Print Queue", stills, name: "print-queue" });
    const rtl = await measureTitlebar(chrome, app.titlebarSpec(), { appName: "Print Queue", widths: [400], dir: "rtl", stills, name: "print-queue" });
    for (const [width, result] of [...Object.entries(ltr), ["400-rtl", rtl[400]]]) assert.deepEqual(layoutProblems(result, parseInt(width, 10)), [], `${width}: ${JSON.stringify(result)}`);
  } finally { destroyPrintQueueComponent(app); }
});

test("a person reads the printer's state and a job's date in their own language", () => {
  const model = new PrintQueueModel({ printers: [{ name: "office", state: "disabled since Tue -\n\tPaused", status: "paused" }, { name: "lab", state: "waiting" }] });
  assert.deepEqual(model.getPrinters().printers.map(({ status, isPaused }) => [status, isPaused]), [["paused", true], [undefined, false]]);
  const app = Object.create(OsPrintQueueApp.prototype), before = globalThis.translationManager;
  globalThis.translationManager = { currentLanguage: "es" };
  try {
    assert.match(app.when("Tue Dec 23 07:05:00 2026"), /23 dic 2026/u);
    assert.equal(app.when("mar 23 dic"), "mar 23 dic");
  } finally { globalThis.translationManager = before; }
});
