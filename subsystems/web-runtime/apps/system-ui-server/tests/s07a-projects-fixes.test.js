import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { emptyChange } from "../src/server/ai/tools/RpcParamCheck.js";
import { withoutRetryTalk } from "../src/server/ai/tools/PlainReply.js";
import { byCreated } from "../src/server/projects/ProjectWorkspaceStore.js";

// s07a (2026-12-10), three faults in one take:
// 1. documentCreate {input: {title, body}, options: {}} was refused as "nothing to change (options is empty)".
test("an empty options object is not 'nothing to change' when another parameter carries the change", () => {
  const schema = z.object({ projectId: z.string().optional(), input: z.object({ title: z.string(), body: z.string().optional() }), options: z.object({ expectedRevision: z.string().optional(), force: z.boolean().optional() }).optional() });
  assert.equal(emptyChange(schema, { input: { title: "Launch brief", body: "# Brief" }, options: {} }), null);
  const update = z.object({ taskId: z.string(), changes: z.object({ title: z.string().optional(), status: z.string().optional() }) });
  assert.equal(emptyChange(update, { taskId: "t1", changes: {} }), "changes", "an update with no changes is still refused");
});

// 2. "The call needs `options` filled in, so I'll retry with the document fields set there." showed in the answer.
test("talk about retrying a call is dropped from what is said between steps", () => {
  assert.equal(withoutRetryTalk("The call needs `options` filled in, so I'll retry with the document fields set there."), "");
  assert.equal(withoutRetryTalk("I've made the plan. Let me retry that call with the title."), "I've made the plan.");
  assert.equal(withoutRetryTalk("Writing the launch brief now."), "Writing the launch brief now.");
});

// 3. "Mark the first beta task as done": tasks were listed by name, so the reviewer took "Fix top blockers…" for the
// first task and blocked marking "Recruit beta testers" (planned first) done. Tasks list in the order they were made.
test("tasks sort in the order they were made", () => {
  const t = (id, created) => ({ metadata: { id, created } });
  const tasks = [t("fix-top-blockers", "2026-12-10T18:08:40.000Z"), t("recruit-beta-testers", "2026-12-10T18:08:25.000Z"), t("set-up-feedback", "2026-12-10T18:08:31.000Z")];
  assert.deepEqual(tasks.sort(byCreated).map((x) => x.metadata.id), ["recruit-beta-testers", "set-up-feedback", "fix-top-blockers"]);
});
