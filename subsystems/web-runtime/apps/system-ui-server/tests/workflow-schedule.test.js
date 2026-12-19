// 2026-12-10 s07b on default: "every Monday at 9, email me last week's invoices" saved a workflow,
// its approval went unanswered, and the Assistant then set a separate wake-up of its own to "run
// workflow email-last-weeks-invoices" every week. The workflow list showed no schedule, the
// wake-up was set for a workflow nobody approved, and it outlived the workflow when that was
// deleted. A workflow now carries its own schedule: one save, one approval (which covers when it
// runs), shown in the list with its next run, and gone with the workflow.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import OsWorkflowService from "../src/server/services/OsWorkflowService.js";
import { createCommandRegistry } from "../src/server/ai/commands/index.js";
import { AgentCatalogue } from "../src/server/ai/catalogue/AgentCatalogue.js";
import { validateWorkflow } from "../src/server/ai/workflows/WorkflowValidator.js";
import { digestOf } from "../src/server/ai/workflows/WorkflowFormat.js";
import { canonicalJson } from "../src/server/automation/AutomationCatalogService.js";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../..");
const commands = createCommandRegistry({ catalogue: new AgentCatalogue({ roots: [path.join(repo, "project/agent-contracts/generated")] }) });

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-sched-"));
  const calls = [];
  const agent = {
    identity: { getCurrentUser: () => ({ uid: 1000 }), requireCurrentUser: () => ({ uid: 1000 }) },
    osConfig: { getCurrentUserConfigDir: () => dir },
    toolLoop: { commands, runUnattended: async (request) => { calls.push(request); return { ok: true, result: { done: request.cmd } }; } },
    _runAsOwner: (fn) => fn(),
    resolvePermissionPolicy: async () => null,
  };
  const notifier = { addNotification: async (n) => n };
  const appServer = { getService: async (name) => ({ AIAgentService: agent, OSNotificationService: notifier }[name] || null), getRpcSchema: async () => null };
  const service = new OsWorkflowService(appServer);
  return { service, calls, dir };
}

// A weekly job that changes something (so the person approves it), as s07b's request makes.
const weekly = {
  id: "weekly-folder", name: "Weekly folder",
  schedule: { every: "week", on: "monday", at: "09:00" },
  steps: [{ id: "made", do: "files mkdir", args: { path: "/tmp/weekly" } }, { notify: "Made it" }],
};

function nextMondayNine(from = new Date()) {
  const d = new Date(from.getFullYear(), from.getMonth(), from.getDate(), 9, 0, 0, 0);
  while (d.getDay() !== 1 || d <= from) d.setDate(d.getDate() + 1);
  return d.toISOString();
}

test("regression s07b: a schedule is part of the workflow -- validated, approved with it, listed with its next run", async (t) => {
  const { service, calls } = setup();
  t.after(() => service.destroy());
  assert.equal((await validateWorkflow(weekly, {})).errors.filter((e) => e.at.startsWith("schedule")).length, 0, "schedule is a workflow key");
  const created = await service.create(weekly);
  assert.equal(created.ok, true, JSON.stringify(created));
  assert.equal(created.approved, false);
  assert.equal(created.schedule, "every Monday at 09:00");
  assert.equal(created.nextRun, null, "nothing runs before the person approves it");
  assert.match(created.note, /not approved.*not even every Monday at 09:00.*workflow approve weekly-folder/su);
  assert.equal(service._scheduleTimers.size, 0);

  const listed = (await service.list()).workflows[0];
  assert.deepEqual([listed.schedule, listed.nextRun, listed.scheduleWaits], ["every Monday at 09:00", null, "approval"]);

  const approved = await service.approve("weekly-folder");
  assert.equal(approved.nextRun, nextMondayNine());
  assert.equal((await service.list()).workflows[0].nextRun, nextMondayNine(), "the list shows when it runs next");
  assert.equal(service._scheduleTimers.get("weekly-folder").at, nextMondayNine());

  // Its time comes: one run, started by the schedule; the same time never runs twice.
  const at = new Date(Date.now() - 1000).toISOString();
  await service._fireSchedule("weekly-folder", at);
  await Promise.all([...service._active.values()].map((e) => e.promise));
  await service._fireSchedule("weekly-folder", at);
  const runs = (await service.runs({ workflowId: "weekly-folder" })).runs;
  assert.equal(runs.length, 1);
  assert.equal(runs[0].trigger, "schedule");
  assert.equal(calls.length, 1);
  assert.equal(service._scheduleTimers.get("weekly-folder").at, nextMondayNine(), "and the next one is set");

  // Moving it to another time changes what was approved: it waits for a new approval.
  const moved = await service.create({ ...weekly, schedule: { every: "day", at: "07:30" } }, { replace: true });
  assert.equal(moved.approved, false);
  assert.equal(service._scheduleTimers.size, 0);

  // Deleting the workflow deletes its schedule: nothing is left to run later.
  await service.approve("weekly-folder");
  assert.equal(service._scheduleTimers.size, 1);
  assert.equal((await service.remove("weekly-folder")).deleted, true);
  assert.equal(service._scheduleTimers.size, 0);
});

test("a schedule's mistakes name the field and what fits; nothing is saved", async (t) => {
  const { service } = setup();
  t.after(() => service.destroy());
  const bad = await service.create({ ...weekly, schedule: { every: "week", at: "9am" } });
  assert.equal(bad.code, "INVALID_WORKFLOW");
  assert.deepEqual(bad.errors.map((e) => e.at).sort(), ["schedule.at", "schedule.on"]);
  assert.match(bad.errors.find((e) => e.at === "schedule.at").expected, /09:00/u);
  assert.deepEqual((await service.list()).workflows, []);
});

test("after a restart, approved schedules are set again", async (t) => {
  const first = setup();
  await first.service.create(weekly);
  await first.service.approve("weekly-folder");
  await first.service.destroy();
  const restarted = new OsWorkflowService(first.service.appServer);
  t.after(() => restarted.destroy());
  await restarted.restore();
  assert.equal(restarted._scheduleTimers.get("weekly-folder")?.at, nextMondayNine());
});

test("a workflow without a schedule keeps the approval digest it had before schedules existed", () => {
  const plain = { name: "Plain", steps: weekly.steps };
  const before = `sha256:${createHash("sha256").update(canonicalJson({ steps: plain.steps, limits: null })).digest("hex")}`;
  assert.equal(digestOf(plain), before);
  assert.notEqual(digestOf(weekly), digestOf({ ...weekly, schedule: { every: "day", at: "09:00" } }));
});
