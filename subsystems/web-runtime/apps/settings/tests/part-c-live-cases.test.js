// settings-app.md, "Human and agent control": every job of the pages for look, input and apps has a check on this computer and
// one on a running system, or a reason why a script can't try it there. The reason counts as "not run", never as passed.
import test from "node:test";
import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import path from "node:path";
import { partC } from "./helpers/part-c-cases.js";

const root = path.join(import.meta.dirname, "../../../../..");
const plan = JSON.parse(await readFile(new URL("./qualification/part-c.json", import.meta.url), "utf8"));

/** Takes the cases down without a system: what they do is not tried here. */
async function cases() {
  const seen = [];
  await partC({
    rpc: async (method) => ({ "FileManagerRpc.getUserDirectories": { home: "/home/x" }, "OSConfigurationRpc.getSetting": { value: null } })[method] ?? null,
    cleanup() {},
    test: async (name, { job, way }) => { seen.push(...[job].flat().map((id) => ({ id, way, name }))); },
    notRun: (name, { job, way }, reason) => seen.push({ id: job, way, name, reason }),
  }, plan);
  return seen;
}

test("every job has a live case or a reason, and the live script names no other job", async () => {
  const seen = await cases(), ids = plan.jobs.map(({ id }) => id);
  assert.deepEqual(ids.filter((id) => !seen.some((item) => item.id === id && item.way === "assistant")), []);
  assert.deepEqual(seen.filter(({ id }) => !ids.includes(id) && id !== "settings-part-c").map(({ id }) => id), []);
  for (const { id, reason } of seen.filter((item) => "reason" in item)) assert.ok(reason?.length > 15, `${id}: no reason`);
});

test("every job has a test on this computer that exists", async () => {
  for (const { id, test: file } of plan.jobs) await access(path.join(root, file)).catch(() => assert.fail(`${id}: ${file}`));
});
