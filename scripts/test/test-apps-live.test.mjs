import test from "node:test";
import { EventEmitter } from "node:events";
import assert from "node:assert/strict";
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { abilitiesOf, abilitiesWithoutScript, answerAdministrator, appsChanged, count, exitCode, personOf, rowsOf } from "../test-apps-live.mjs";
import { ROOT, checkTimeout, importedFile, qualificationContext, runCheck } from "../qualify-app.mjs";
import { allResults, keptChecks, readResults, resultFile, saveCheck } from "../lib/app-live-results.mjs";
import { readAgentSources } from "../lib/agent-catalogue-sources.mjs";
import { readRan, rowsByWay, waysRan } from "../lib/live-ran.mjs";
import { LiveApp, resultOf } from "./live-app.mjs";
import { openScreen } from "./real-hands.mjs";

const apps = [{ id: "org.appmage.Files", package: { name: "files" }, commands: [{ id: "files.refresh", kind: "feature-command" }, { id: "app.menu.invoke", kind: "live-menu-fallback" }], controls: [] },
  { id: "org.appmage.Mail", component: { source: "subsystems/web-runtime/apps/mail/src/client/components/OsMailApp.js" }, commands: [] }];

test("a change in an app's folder picks that app, shared code picks all, text picks none", () => {
  assert.deepEqual(appsChanged(["subsystems/web-runtime/apps/files/src/client/FilesModel.js", "CHANGELOG.md", "project/agent-contracts/generated/catalogue.json"], apps).ids, ["org.appmage.Files"]);
  assert.deepEqual(appsChanged(["subsystems/web-runtime/apps/mail/tests/x.test.js"], apps).ids, ["org.appmage.Mail"]);
  const shared = appsChanged(["subsystems/web-runtime/apps/files/a.js", "subsystems/web-runtime/apps/system-ui-server/src/server/rpc/SystemRpc.js"], apps);
  assert.equal(shared.all, true); assert.equal(shared.ids.length, 2);
  assert.deepEqual(appsChanged(["project/docs/user/index.md"], apps).ids, []);
});

test("an ability without a job is listed, so it can't go unnoticed", () => {
  assert.deepEqual(abilitiesOf(apps[0], null), ["files.refresh"]);
  assert.deepEqual(abilitiesOf(apps[0], { operationInventory: { jobs: [{ id: "refresh", execution: { reference: "files.refresh" } }] } }), ["refresh"]);
});

test("a new or changed ability without a live check is named", () => {
  const item = (id, more = {}) => ({ id, kind: "feature-command", description: id, source: "a.js", ...more });
  const authored = { operationInventory: { jobs: [{ id: "rename", execution: { reference: "f.rename" } }, { id: "copy", execution: { reference: "f.copy" } }] },
    qualification: { checks: [{ kind: "live", jobs: ["rename"] }, { kind: "host", jobs: ["copy"] }] } };
  const before = { commands: [item("f.old"), item("f.moved"), item("f.rename"), item("f.copy")] };
  const app = { commands: [item("f.old"), item("f.moved", { source: "b.js" }), item("f.rename", { risk: "outward" }), item("f.copy", { risk: "outward" }), item("f.new")] };
  assert.deepEqual(abilitiesWithoutScript(app, before, authored), ["f.copy", "f.new"], "a host test alone is not enough");
  assert.deepEqual(abilitiesWithoutScript(app, app, authored), []);
});

const check = { id: "everyday", jobs: ["make"] };
const cases = (over = {}) => ["person", "assistant", "failure", "reopen"].map((way) => ({ name: way, job: "make", way, status: "passed", ...(over[way] || {}) }));

test("not run is never passed, and a failure is never hidden", () => {
  assert.equal(exitCode({ passed: 3, failed: 0, notRun: 0 }), 0);
  assert.equal(exitCode({ passed: 3, failed: 0, notRun: 1 }), 3);
  assert.equal(exitCode({ passed: 0, failed: 0, notRun: 0 }), 3);
  assert.equal(exitCode({ passed: 3, failed: 1, notRun: 1 }), 1);
  assert.deepEqual(count(rowsOf(check, { passed: true }, { cases: cases() })), { passed: 4, failed: 0, notRun: 0 });
  assert.deepEqual(count(rowsOf(check, { passed: false }, { cases: cases({ person: { status: "odd" } }) })), { passed: 3, failed: 1, notRun: 0 });
  // a script that forgets one of the four ways
  assert.deepEqual(count(rowsOf(check, { passed: true }, { cases: cases().slice(0, 3) })), { passed: 3, failed: 0, notRun: 1 });
  // cases that all pass in a run that doesn't count
  assert.equal(count(rowsOf(check, { passed: false }, { cases: cases() })).failed, 1);
  assert.equal(count(rowsOf(check, { passed: false }, { cases: cases(), left: ["folder still there"] })).failed, 1);
  // an older script: one answer for all its jobs
  assert.deepEqual(count(rowsOf({ id: "installed", jobs: ["a", "b"] }, { passed: false, code: 1, outputPath: "x.log" }, undefined)), { passed: 0, failed: 2, notRun: 0 });
  // one that names what it tried: the rest is not run, with its reason, and never failed or passed
  const named = { passed: true, blockedJobs: { b: "needs a VM" }, qualification: { cleanup: true, exactTarget: true, jobs: ["a"], gates: ["semantic"] } }, old = { id: "installed", jobs: ["a", "b"], gates: ["semantic"] };
  const rows = rowsOf(old, { passed: false, code: 0, outputPath: "x.log" }, named);
  assert.deepEqual([count(rows), rows[1].reason], [{ passed: 1, failed: 0, notRun: 1 }, "needs a VM"]);
  assert.equal(count(rowsOf(old, { passed: false, code: 1, outputPath: "x.log" }, named)).failed, 2);
  // Went through to its clean-up with one job wrong: that job alone has failed.
  const wrong = { passed: false, partial: { cleanup: true, exactTarget: true, gates: [], jobs: ["a"] }, failedJobs: { b: "one pixel off" } };
  const judged = rowsOf({ id: "installed", jobs: ["a", "b"] }, { passed: false, code: 3, outputPath: "x.log" }, wrong);
  assert.deepEqual(judged.map((row) => [row.job, row.status, row.reason]), [["a", "passed", ""], ["b", "failed", "one pixel off"]]);
  assert.equal(count(rowsOf({ id: "installed", jobs: ["a", "b"] }, { passed: false, code: 1, outputPath: "x.log" }, wrong)).failed, 2);
});

test("only the named administrator's question is answered, and nobody is asked again after a refusal", async () => {
  const started = [], start = (args) => { const child = new EventEmitter(); child.kill = () => { child.killed = true; }; started.push({ args, child }); return child; };
  answerAdministrator({ id: "installed" }, "t1", start).stop();
  assert.equal(started.length, 0);
  const answering = answerAdministrator({ id: "all", administrator: "system.monitor.all" }, "t1", start);
  assert.deepEqual(started[0].args.slice(0, 6), ["instance", "auth-prompt", "--instance", "t1", "--expect", "system.monitor.all"]);
  started[0].child.emit("exit", 2);
  await new Promise((resolve) => setTimeout(resolve, 1100));
  assert.equal(started.length, 1);
  answering.stop();
});

test("the person at the screen is found, and never guessed", () => {
  assert.equal(personOf([{ class: "user", seat: "seat0", uid: 1000 }, { class: "manager", seat: null, uid: 1000 }, { class: "greeter", seat: "seat0", uid: 953 }, { class: "user", seat: null, uid: 0 }]), "1000");
  assert.throws(() => personOf([{ class: "greeter", seat: "seat0", uid: 953 }]), /Nobody is logged in/u);
  assert.throws(() => personOf([{ class: "user", seat: "seat0", uid: 1000 }, { class: "user", seat: "seat1", uid: 1001 }]), /Several/u);
});

test("a job counts only when all its cases passed", () => {
  const result = resultOf({ appId: "a", cases: [...cases(), { name: "x", job: ["make", "keep"], way: "reopen", status: "failed" }, { name: "y", job: "other", way: "person", status: "passed" }] });
  assert.equal(result.passed, false);
  assert.deepEqual(result.qualification.jobs, ["other"]);
  assert.ok(!result.qualification.gates.includes("verification"));
  assert.equal(resultOf({ appId: "a", cases: [] }).passed, false);
  assert.equal(resultOf({ appId: "a", cases: cases(), left: ["x"] }).passed, false);
});

test("a check may take longer than three minutes, never longer than 30", () => {
  assert.equal(checkTimeout({}), 180_000);
  assert.equal(checkTimeout({ kind: "live" }), 1_800_000, "a person's work with real clicks takes its time");
  assert.equal(checkTimeout({ timeoutMs: 600_000 }), 600_000);
  assert.equal(checkTimeout({ timeoutMs: 9e9 }), 1_800_000);
});

/** A system with one app: just enough of os-cfg's answers for LiveApp. */
function system() {
  const calls = [], state = { open: false, breaks: false };
  const target = { appId: "org.appmage.Files", surfaceKind: "app", windowInstanceId: "w1", controllerInstanceId: "c1", generation: 1, surface: "files" };
  const cli = async (args) => {
    calls.push(args.slice(0, 5).join(" "));
    if (args[1] === "call") {
      if (args[2].endsWith("listWindows")) return state.open ? [{ id: "7", appId: target.appId, windowInstanceId: "w1" }] : [];
      if (args[2].endsWith("dismissTransientSurface")) { state.launcherClosed = true; return { success: true }; }
      if (args[2].endsWith("performAction")) { state.open = false; return { success: true }; }
    }
    if (args[1] === "resolve") return target;
    if (args[1] === "batch") {
      if (args[4] === "shell:system_overlay") state.open = true;
      if (state.breaks || (state.noRow && args[4] === "shell:system_overlay")) return { ok: false, results: [{ ok: false, error: "Timed out waiting for .row" }] };
      return { ok: true, results: [{ ok: true, value: 1 }] };
    }
    throw new Error(`not expected: ${args.join(" ")}`);
  };
  return { cli, calls, state };
}

test("a script opens the app through the launcher, takes a picture of a failure and cleans up whatever happened", async () => {
  const scratchRoot = await mkdtemp(path.join(os.tmpdir(), "live-app-test-"));
  const said = [], write = process.stdout.write, before = process.exitCode;
  try {
    const { cli, calls, state } = system();
    const pictures = [], undone = [];
    const app = new LiveApp({ uid: "1000", appId: "org.appmage.Files", name: "Files", cli, picture: async (file) => { pictures.push(file); }, pictures: "/run-folder", scratchRoot });
    app.cleanup(() => undone.push("first")); app.cleanup(() => undone.push("second"));
    await app.test("open", { job: "make", way: "person" }, () => app.openFromLauncher());
    assert.ok(calls.some((call) => call.includes("shell:panel")) && calls.some((call) => call.includes("shell:system_overlay")), "through the panel and the launcher");
    assert.ok(!calls.some((call) => call.includes("launchApp")));
    state.breaks = true;
    const broken = await app.test("click", { job: "make", way: "failure" }, () => app.person([{ action: "click", selector: ".row" }]));
    assert.equal(broken.status, "failed"); assert.match(broken.reason, /Timed out/u); assert.deepEqual(pictures, [broken.picture]);
    process.stdout.write = (text) => { said.push(text); return true; };
    const result = await app.finish();
    process.stdout.write = write;
    assert.equal(result.passed, false); assert.equal(state.open, false, "closed again"); assert.deepEqual(undone, ["second", "first"]);
    assert.deepEqual(JSON.parse(said.at(-1)).cases.map((item) => item.status), ["passed", "failed"]);
    assert.deepEqual(await readdir(scratchRoot), [], "nothing stays, pictures neither");
  } finally { process.stdout.write = write; process.exitCode = before; await rm(scratchRoot, { recursive: true, force: true }); }
});

test("an app that is open already is left alone, and what follows is not run", async () => {
  const { cli, state } = system(); state.open = true;
  const app = new LiveApp({ uid: "1000", appId: "org.appmage.Files", name: "Files", cli, picture: async () => {}, scratchRoot: os.tmpdir() });
  assert.match((await app.test("open", { job: "make", way: "person" }, () => app.openFromLauncher())).reason, /already open/u);
  assert.equal((await app.test("next", { job: "make", way: "assistant" }, () => assert.fail("must not run"))).status, "not run");
  assert.equal(state.open, true);
});

test("on a release image the person's cases are not run, and the Assistant's still are", async () => {
  const { cli, state } = system();
  const release = async (args) => {
    if (args[1] === "batch") throw Object.assign(new Error("Selector/eval UI automation is development-only"), { code: "RAW_UI_DISABLED" });
    if (args[1] === "call" && args[2].endsWith("launchApp")) { state.open = true; return { success: true }; }
    return cli(args);
  };
  const app = new LiveApp({ uid: "1000", appId: "org.appmage.Files", name: "Files", cli: release, picture: async () => assert.fail("no failure, no picture"), scratchRoot: os.tmpdir() });
  const opened = await app.test("open", { job: "make", way: "person" }, () => app.openFromLauncher());
  assert.equal(opened.status, "not run"); assert.match(opened.reason, /release image/u);
  assert.equal((await app.test("the Assistant's way", { job: "make", way: "assistant" }, () => assert.ok(app.target))).status, "passed");
  assert.equal(resultOf({ appId: app.appId, cases: app.cases }).passed, false, "not run never counts as passed");
  await rm(app.folder, { recursive: true, force: true });
});

test("the result of a live check counts, printed on one line or over several", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "live-result-"));
  const result = { ok: true, qualification: { cleanup: true, exactTarget: true, gates: ["semantic"], jobs: ["make"] } };
  const run = async (...printed) => (await runCheck(root, "org.appmage.Fixture", { id: "installed", kind: "live", argv: [process.execPath, "-e", `process.stdout.write(${JSON.stringify(printed.join("\n"))})`], gates: ["semantic"], jobs: ["make"] }, {})).record.passed;
  try {
    assert.equal(await run("started", JSON.stringify(result), ""), true, "one line");
    assert.equal(await run("started", JSON.stringify(result, null, 2), ""), true, "several lines");
    assert.equal(await run(JSON.stringify(result, null, 2), JSON.stringify({ ok: false }, null, 2)), false, "the last result decides");
    assert.equal(await run(JSON.stringify({ outer: result }, null, 2)), false, "a part of a result is not the result");
    assert.equal(await run("no result"), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("a launcher that didn't find the app is closed again, after the picture", async () => {
  const { cli, state } = system(); state.noRow = true;
  const app = new LiveApp({ uid: "1000", appId: "org.appmage.Files", name: "Files", cli, picture: async () => assert.equal(state.launcherClosed, undefined), pictures: "/run-folder", scratchRoot: os.tmpdir() });
  assert.equal((await app.test("open", { job: "make", way: "person" }, () => app.openFromLauncher())).status, "failed");
  assert.equal(state.launcherClosed, true);
  await rm(app.folder, { recursive: true, force: true });
});

test("a repeated run leaves out only what passed on the same code and the same image", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "live-results-"));
  try {
    const file = resultFile(root, "t1", "org.appmage.Files"), about = { appId: "org.appmage.Files", instance: "t1" };
    const now = { fingerprint: "sha256:a", system: "dev 2" }, checks = ["good", "bad", "older", "other-image", "part", "never", "empty"].map((id) => ({ id }));
    const row = (status) => ({ job: "make", way: "person", name: "make", status });
    assert.equal(await readResults(file), null);
    await saveCheck(file, about, "good", { ...now, commit: "1", rows: [row("passed")] });
    await saveCheck(file, about, "bad", { ...now, commit: "1", rows: [row("passed"), row("failed")] });
    await saveCheck(file, about, "older", { ...now, fingerprint: "sha256:b", commit: "1", rows: [row("passed")] });
    await saveCheck(file, about, "other-image", { ...now, system: "dev 1", commit: "1", rows: [row("passed")] });
    await saveCheck(file, about, "part", { ...now, commit: "1", rows: [row("passed"), row("not run")] });
    await saveCheck(file, about, "empty", { ...now, commit: "1", rows: [] });
    const results = await readResults(file);
    assert.deepEqual([...keptChecks(results, checks, now).keys()], ["good", "part"]);
    assert.equal(keptChecks(results, checks, now).get("part").rows[1].status, "not run", "it stays not run");
    assert.equal(keptChecks(results, checks, { ...now, fingerprint: null }).size, 0, "unknown code is never the same code");
    await saveCheck(file, about, "bad", { ...now, commit: "2", rows: [row("passed")] });
    assert.deepEqual([...keptChecks(await readResults(file), checks, now).keys()], ["good", "bad", "part"]);
    assert.deepEqual((await allResults(root)).map((item) => [item.instance, item.appId]), [["t1", "org.appmage.Files"]]);
    await writeFile(file, "{");
    await assert.rejects(readResults(file), "a broken file is not the same as no result");
    assert.throws(() => resultFile(root, "../t1", "org.appmage.Files"));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("the fingerprint follows a live script's shared helpers and a built module's source", async () => {
  const live = "subsystems/web-runtime/apps/files/tests/live/everyday.live.mjs";
  assert.equal(await importedFile(ROOT, live, "./live-app.mjs"), "scripts/test/live-app.mjs");
  assert.equal(await importedFile(ROOT, "subsystems/web-runtime/apps/system-ui-server/tests/x.test.js", "../src/server/rpc/NoSuchRpc.js.transpiled.mjs"), "subsystems/web-runtime/apps/system-ui-server/src/server/rpc/NoSuchRpc.js");
  assert.equal(await importedFile(ROOT, "subsystems/web-runtime/apps/files/src/client/a.js", "./live-app.mjs"), "subsystems/web-runtime/apps/files/src/client/live-app.mjs", "an app's own code gets no such help");
});

test("every app with a live script has a fingerprint, so its evidence can count", async () => {
  const { apps: all } = await readAgentSources(ROOT, "apps");
  for (const id of ["org.appmage.Chat", "org.appmage.Files", "org.appmage.Mail"]) {
    assert.ok(all.some((app) => app.id === id));
    const context = await qualificationContext(id);
    assert.deepEqual(context.findings.filter((item) => /source invalid|512 files/u.test(item)), [], id);
    assert.match(context.fingerprint, /^sha256:/u);
  }
});

test("the test keyboard types only on an open screen with somebody signed in", async () => {
  const seat = (session, about) => async (_program, [what]) => ({ stdout: what === "show-seat" ? `${session}\n` : about });
  await openScreen(seat("3", "Class=user\nLockedHint=no\n"));
  for (const [session, about] of [["3", "Class=user\nLockedHint=yes\n"], ["1", "Class=greeter\nLockedHint=no\n"], ["", ""], ["3", ""]]) await assert.rejects(openScreen(seat(session, about)), /nothing was typed/u);
});

test("an older script's calls tell in which ways it did a job, and nothing more than they show", () => {
  const line = (kind, status, window, what) => [kind, status, window && Buffer.from(JSON.stringify({ controllerInstanceId: window })).toString("base64"), kind === "screen" ? Buffer.from(what).toString("base64") : what].join("\t");
  const ran = readRan([
    line("command", 1, "a", "pad.save"), line("command", 0, "a", "pad.save"), line("command", 0, "b", "pad.save"),
    line("command", 0, "a", "pad.open"), line("screen", 0, "", `document.querySelector('[data-command="pad.open"]').click()`),
    line("screen", 0, "", `return document.querySelector('[data-command="pad.close"]').title`), line("rpc", 0, "", "PadRpc.list"), line("command", 1, "a", "pad.print"),
  ].join("\n"));
  assert.deepEqual(waysRan("pad.save", ran), ["assistant", "failure", "reopen"]);
  assert.deepEqual(waysRan("pad.open", ran), ["person", "assistant"]);
  assert.deepEqual(waysRan("pad.close", ran), [], "looking is not doing");
  assert.deepEqual(waysRan("PadRpc.list", ran), ["assistant"]);
  assert.deepEqual(waysRan("pad.print", ran), [], "refused, and never done after that");
  const jobs = [{ id: "save", execution: { reference: "pad.save" } }];
  assert.deepEqual(rowsByWay([{ job: "save", way: "", status: "failed" }], jobs, ran).length, 1, "a job that failed is shown in no way");
  assert.deepEqual(rowsByWay([{ job: "save", way: "", status: "passed" }], jobs, ran).map((row) => row.way), ["", "assistant", "failure", "reopen"]);
});

test("the recorder passes each call on unchanged and writes it down", async () => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "live-ran-")), real = path.join(folder, "real"), first = path.join(folder, "first");
  try {
    await mkdir(real); await mkdir(first);
    await writeFile(path.join(real, "os-cfg"), '#!/bin/sh\nprintf "%s|" "$@"\n[ "$5" != bad ]\n', { mode: 0o755 });
    await copyFile(new URL("./os-cfg-ran.sh", import.meta.url), path.join(first, "os-cfg")); await chmod(path.join(first, "os-cfg"), 0o755);
    const call = (...args) => spawnSync("os-cfg", args, { encoding: "utf8", env: { PATH: `${first}:${real}:${process.env.PATH}` } });
    const good = call("ui", "semantic", '{"controllerInstanceId":"w 1"}', "command", "pad.save", "--value", '{"a":"b c"}');
    assert.deepEqual([good.status, good.stdout], [0, 'ui|semantic|{"controllerInstanceId":"w 1"}|command|pad.save|--value|{"a":"b c"}|']);
    assert.equal(call("ui", "semantic", "{}", "command", "bad").status, 1);
    assert.deepEqual(readRan(await readFile(path.join(first, "ran.log"), "utf8")), [{ kind: "command", ok: true, window: "w 1", what: "pad.save" }, { kind: "command", ok: false, window: null, what: "bad" }]);
  } finally { await rm(folder, { recursive: true, force: true }); }
});
