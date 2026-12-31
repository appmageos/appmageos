import test from "node:test";
import assert from "node:assert/strict";
import { appPage, completionTask, gapsOutsideTask, jobRows, lastResult, levelsOf, missingOf, namesJob, openPoints, parseTask, tasksOf, totalPage, SCRIPTED } from "../app-status.mjs";

const row = (status, more = {}) => ({ job: "make", way: "person", name: "make", status, input: "real", ...more });
const run = (status, more = {}, instance = "t1") => ({ instance, checks: { everyday: { commit: "abcdef0123", uncommitted: false, fingerprint: "now", at: "2026-12-25T10:00:00Z", rows: [row(status)], ...more } } });

test("only a pass on the code of today counts as passed", () => {
  const status = (...runs) => lastResult(runs, "make", "person", "now").status;
  assert.equal(status(run("passed")), "passed");
  assert.equal(status(run("passed", { fingerprint: "before" })), "older");
  assert.equal(status(run("passed", { uncommitted: true })), "older", "code that no commit names");
  assert.equal(lastResult([run("passed")], "make", "person", null).status, "older", "the code of today can't be read");
  assert.equal(status(run("not run")), "not run");
  assert.equal(status(run("failed", { fingerprint: "before" })), "failed", "stays failed until it runs again");
  assert.equal(status(), "unknown");
  assert.equal(status(run("passed", { rows: [row("passed"), row("failed")] })), "failed", "one of two cases failed");
  assert.equal(status(run("passed"), run("failed", { at: "2026-12-26T10:00:00Z" }, "acer")), "failed", "the newer one counts");
});

test("a later script without a case for a job doesn't hide what another one showed", () => {
  const at = "2026-12-26T10:00:00Z", none = row("not run", { reason: "the script has no such case" });
  assert.equal(lastResult([run("passed"), run("", { at, rows: [none] }, "acer")], "make", "person", "now").status, "passed");
  assert.equal(lastResult([run("", { at, rows: [none] }, "acer"), run("passed")], "make", "person", "now").status, "passed");
  assert.equal(lastResult([run("", { rows: [none] })], "make", "person", "now").status, "not run", "nobody has a case");
  assert.equal(lastResult([run("passed"), run("not run", { at, rows: [row("not run", { reason: "no camera" })] })], "make", "person", "now").status, "not run", "a named reason counts");
});

const facts = (more = {}) => ({ id: "org.appmage.Files", name: "Files", specs: [{ file: "a.md", there: true }], review: [], unlisted: [], withoutAssistant: [], userDoc: "usage.md", agentDoc: "files.md", unnamed: [], websitePage: "files.md", untranslated: [], changelog: ["- Files"], missing: [], tasks: [],
  jobs: jobRows([{ id: "make" }], [{ instance: "t1", checks: { everyday: { commit: "abcdef0123", uncommitted: false, fingerprint: "now", at: "2026-12-25T10:00:00Z", rows: ["person", "assistant", "failure", "reopen", "request"].map((way) => row("passed", { way })) } } }], "now"), ...more });

test("an app is complete only when nothing is open", () => {
  assert.deepEqual(openPoints(facts()), []);
  assert.match(appPage(facts()), /\*\*Complete\.\*\*/u);
  for (const more of [{ jobs: [] }, { review: ["x"] }, { unlisted: ["x"] }, { specs: [] }, { specs: [{ file: "a.md", there: false }] }, { userDoc: null }, { agentDoc: null }, { unnamed: ["make"] }, { websitePage: null }, { untranslated: ["x"] }, { changelog: [] }, { missing: [{ id: "x" }] }]) {
    assert.equal(openPoints(facts(more)).length, 1, JSON.stringify(more).slice(0, 80));
  }
  const never = jobRows([{ id: "make" }], [], "now");
  assert.equal(openPoints(facts({ jobs: never })).length, 3, "one for each level");
  assert.deepEqual(openPoints(facts({ withoutAssistant: ["make"] })), ["1 of 1 jobs are not proven through the commands", "the Assistant has no way to do 1 jobs"]);
  const total = totalPage([facts(), facts({ jobs: jobRows([{ id: "make" }], [], "now") })], { commit: "abc", uncommitted: false });
  assert.match(total, /1 of 2 apps are complete/u);
});

test("a result without a way is shown, and proves no single way", () => {
  const old = jobRows([{ id: "make" }], [run("passed", { rows: [row("passed", { way: "" })] })], "now");
  assert.equal(old[0].whole.status, "passed");
  assert.equal(old[0].person.status, "unknown");
  assert.deepEqual(levelsOf(facts({ jobs: old })).done, [0, 0, 0]);
});

test("the levels count all jobs and are never mixed", () => {
  const rows = ["person", "failure", "reopen"].map((way) => row("passed", { way }));
  const jobs = jobRows([{ id: "make" }, { id: "other" }], [run("passed", { rows: [...rows, row("passed", { way: "assistant", job: "other" }), row("failed", { way: "request" })] })], "now");
  const levels = levelsOf(facts({ jobs }));
  assert.deepEqual([levels.done, levels.tried], [[1, 1, 0], 1]);
  assert.match(appPage(facts({ jobs })), /Level 1, the app \| 1 of 2 \(50 %\)/u);
  assert.match(appPage(facts({ jobs })), /Fleet automation \| after 0\.4/u);
});

test("one task holds the gaps, and one that it doesn't name is shown", () => {
  const task = parseTask("backlog/TASK-9-x.md", "---\nid: TASK-9\ntitle: \"Files\"\nstatus: backlog\n---\nOpen points of: org.appmage.Files\n\n- [ ] Level 1: `make`, `copy`. Proof: the live script.\n- [ ] Level 2: make-all\n");
  assert.equal(completionTask("org.appmage.Files", [task]), task);
  assert.equal(completionTask("org.appmage.FilesX", [task]), null);
  const jobs = jobRows([{ id: "make" }], [], "now");
  assert.deepEqual(gapsOutsideTask(facts({ jobs, task })), ["Level 2: make", "Level 3: make"]);
  assert.equal(gapsOutsideTask(facts({ jobs, missing: [{ id: "copy" }] })).length, 4, "no task: all of them");
});

test("a guide names a job by its command or by its words in one paragraph", () => {
  const job = { id: "mute-chat", execution: { reference: "ChatRpc.setMuted" } };
  assert.ok(namesJob("Use ChatRpc.setMuted.", job));
  assert.ok(namesJob("Muting a chat\nkeeps it quiet.", job));
  assert.ok(!namesJob("Mute the sound.\n\nOpen a chat.", job));
});

test("open tasks are found by the app's id or by its name in the title, and done ones are left out", () => {
  const app = { id: "org.appmage.Files", identity: { name: "Files" } };
  const task = (title, status, text = "") => parseTask(`${status}/TASK-9-x.md`, `---\nid: TASK-9\ntitle: "${title}"\nstatus: ${status}\n---\n${text}`);
  const found = tasksOf(app, [task("Files loses a tab", "backlog"), task("Profiles", "backlog"), task("A tab", "in-progress", "org.appmage.Files"), task("Files", "done")]);
  assert.deepEqual(found.map((item) => item.title), ["Files loses a tab", "A tab"]);
});

test("what is closed on purpose is not a missing feature", () => {
  const authored = { operationInventory: { unsupportedJobs: [{ id: "menu", nonJobCapability: true }, { id: "code", closed: "secret" }, { id: "wanted", reason: "not built" }] } };
  assert.deepEqual(missingOf(authored).map((item) => item.id), ["wanted"]);
});

test("a person's case that a script clicked through in the page isn't passed", () => {
  const status = (rows) => lastResult([run("passed", { rows })], "make", "person", "now").status;
  assert.equal(status([row("passed")]), "passed");
  for (const input of ["page", "none", undefined]) assert.equal(status([row("passed"), row("passed", { input })]), SCRIPTED, String(input));
  assert.equal(status([row("failed"), row("passed", { input: "page" })]), "failed");
  assert.equal(lastResult([run("passed", { rows: [row("passed", { way: "failure", input: "page" })] })], "make", "failure", "now").status, "passed");
});
