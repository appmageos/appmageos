import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm, stat, statfs, open, readdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import assert from "node:assert/strict";
import { semanticResult } from "./appmage-live-lib.mjs";

const exec = promisify(execFile);
const uid = process.argv[2]; assert.match(uid || "", /^\d+$/u);
const ownedHistory = process.argv[3] === "owned-history";
const ownedControls = process.argv[3] === "owned-controls";
assert.ok(!process.argv[3] || ownedHistory || ownedControls, "Unknown Tasks live mode");
async function cli(args) {
  try { return JSON.parse((await exec("os-cfg", [...args, "--uid", uid], { timeout: 35_000, maxBuffer: 2 * 1024 * 1024 })).stdout); }
  catch (error) {
    let response;
    for (const text of [error.stdout, error.stderr]) { try { response = JSON.parse(String(text || "").replace(/\x1b\[[0-9;]*m/g, "").trim()); if (response) break; } catch {} }
    const failed = response?.results?.find(item => !item.ok);
    throw Object.assign(new Error(failed?.error || response?.error || "Tasks CLI failed"), { code: failed?.code || response?.code || "CLI_FAILED" });
  }
}
const rpc = (method, params = {}) => cli(["rpc", "call", method, "--params-base64", Buffer.from(JSON.stringify(params)).toString("base64url")]);
const resolved = await cli(["ui", "resolve", "--surface", "shell:system_overlay"]);
assert.ok(resolved.commands?.some(command => command.id === "desktop.tasks.refresh"), "Installed Tasks Feature is missing");
const host = Object.fromEntries(["appId", "surfaceKind", "windowInstanceId", "controllerInstanceId", "generation", "surface"].filter(key => resolved[key] != null).map(key => [key, resolved[key]]));
const command = async (id, value) => {
  const deadline = Date.now() + 10_000;
  for (;;) {
    try { return semanticResult(await cli(["ui", "semantic", JSON.stringify(host), "command", id, "--value", JSON.stringify(value)]), host, id).data; }
    catch (error) {
      // Mounted commands finish asynchronously. Retry only the read/refresh
      // that was explicitly refused BEFORE admission, never an unknown effect.
      if (id !== "desktop.tasks.refresh" || error.code !== "COMMAND_BUSY" || Date.now() >= deadline) throw error;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
};
const state = async id => (await command("app.state.read", { id })).value;
assert.equal((await state("desktop.overlay.state")).activeComponent, null, "Refuse replacing a user's popup");
const directory = await mkdtemp("/tmp/appmage-tasks-live-");
let owned; let passed = false;
let fixtureFolder = null;
const ownedJobs = new Set();
const physicalControls = [];
let phase = "initializing";
const jobIdentity = task => ({ id: task.id, startTime: task.startTime, systemJob: task.systemJob === true, status: task.status });
const taskList = () => rpc("TaskRunnerRpc.listTasks", { strict: true });
let unrelatedBaseline;
async function wait(probe, label = phase) {
  const deadline = Date.now() + 12_000;
  do { const value = await probe(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 50)); } while (Date.now() < deadline);
  throw new Error(`Tasks state did not settle: ${label}`);
}
async function inspect(humanRefresh = false) {
  const file = `${directory}/inspect.js`;
  await writeFile(file, `
    const roots = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsSystemOverlay');
    if (roots.length !== 1 || roots[0].activeTransient?.requestId !== ${JSON.stringify(owned.requestId)} || roots[0].activeTransient.generation !== ${owned.generation}) throw new Error('STALE_TARGET');
    const tasks = roots[0].instances.tasks;
    if (!tasks?.element?.isConnected) throw new Error('TARGET_NOT_READY');
    ${humanRefresh ? `const retry = [...tasks.element.querySelectorAll('button')].filter(item => item.dataset.command === 'desktop.tasks.refresh');
      if (retry.length !== 1 || retry[0].disabled) throw new Error('Missing shared refresh binding'); retry[0].click();` : ""}
    return { active: tasks.active, ready: tasks.dataReady, loading: tasks.loading,
      error: Boolean(tasks.loadError || tasks.operationError), bindings: tasks._commandBindings.size,
      tasks: tasks.tasks.filter(item => tasks.isTaskForCentralRunner(item)).length,
      unsupportedRootPauseButtons: [...tasks.element.querySelectorAll('[data-task-id]')].some(row => tasks.tasks.find(item => item.id === row.dataset.taskId)?.systemJob && [...row.querySelectorAll('button')].some(button => ['Pause','Resume'].includes(button.getAttribute('aria-label')))) };
  `);
  return cli(["ui", "eval", file, "--surface", host.controllerInstanceId]);
}
async function ownedTaskControl(job, operation, human = false) {
  if (!human) return command("desktop.tasks.job.control", { target: owned, job: jobIdentity(job), operation });
  const file = `${directory}/control.js`;
  await writeFile(file, `
    const roots = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsSystemOverlay');
    if (roots.length !== 1 || roots[0].activeTransient?.requestId !== ${JSON.stringify(owned.requestId)} || roots[0].activeTransient.generation !== ${owned.generation}) throw new Error('STALE_TARGET');
    const tasks = roots[0].instances.tasks;
    const record = tasks.tasks.find(item => item.id === ${JSON.stringify(job.id)});
    if (!record || record.startTime !== ${JSON.stringify(job.startTime)} || record.status !== ${JSON.stringify(job.status)} || record.systemJob) throw new Error('STALE_TARGET');
    const rows = [...tasks.element.querySelectorAll('[data-task-id]')].filter(row => row.dataset.taskId === record.id);
    if (rows.length !== 1) throw new Error('AMBIGUOUS_TARGET');
    const label = tasks.t(${JSON.stringify({ pause: "Pause", resume: "Resume", cancel: "Cancel" }[operation])});
    const buttons = [...rows[0].querySelectorAll('button')].filter(button => button.dataset.command === 'desktop.tasks.job.control' && button.getAttribute('aria-label') === label && !button.disabled);
    if (buttons.length !== 1) throw new Error('CONTROL_NOT_ACTIONABLE');
    buttons[0].click(); return { dispatched: true };`);
  await cli(["ui", "eval", file, "--surface", host.controllerInstanceId]);
}
async function digestFile(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}
async function cooperativeTransferProof() {
  const bytes = 2 * 1024 * 1024 * 1024;
  const volume = await statfs(fixtureFolder);
  assert.ok(volume.bavail * volume.bsize > bytes * 3 + 64 * 1024 * 1024, "Insufficient fixture free-space budget");
  assert.equal((await rpc("FileManagerRpc.createFile", { parentPath: fixtureFolder, name: "large.bin" })).success, true);
  const source = `${fixtureFolder}/large.bin`;
  // Nonzero data avoids sparse/zero-write optimizations completing the entire
  // transfer before its controls can be observed. Memory stays bounded to1MiB.
  const handle = await open(source, "r+");
  try {
    const block = Buffer.alloc(1024 * 1024, 0xa7);
    for (let offset = 0; offset < bytes;) {
      const { bytesWritten } = await handle.write(block, 0, Math.min(block.length, bytes - offset), offset);
      assert.ok(bytesWritten > 0); offset += bytesWritten;
    }
    await handle.sync();
  } finally { await handle.close(); }
  const before = await stat(source); const beforeDigest = await digestFile(source);
  const destination = `${fixtureFolder}/destination`;
  const stageSize = async stage => (await stat(stage).catch(error => { if (error.code === "ENOENT") return null; throw error; }))?.size ?? null;
  for (const humanPause of [false, true]) {
    phase = `copy admission, humanPause:${humanPause}`;
    const admitted = await rpc("FileManagerRpc.copyOrMove", { sourcePaths: [source], targetDirectory: destination, isMove: false });
    assert.equal(admitted.success, true); assert.match(admitted.taskId, /^[0-9a-f-]{36}$/u); ownedJobs.add(admitted.taskId);
    const task = () => taskList().then(tasks => tasks.find(item => item.id === admitted.taskId));
    phase = `partial staging, humanPause:${humanPause}`;
    const stage = await wait(async () => {
      const names = (await readdir(destination)).filter(name => /^\.appmage-transfer-[0-9a-f-]+\.part$/u.test(name));
      assert.ok(names.length <= 1, "Fixture staging identity must be unique");
      if (!names.length) return null;
      const candidate = `${destination}/${names[0]}`; const size = await stageSize(candidate);
      return size > 0 && size < bytes ? candidate : null;
    });
    await command("desktop.tasks.refresh", { target: owned });
    phase = `pause, humanPause:${humanPause}`;
    const running = await task(); assert.equal(running.status, "running"); assert.equal(running.pausable, true);
    await ownedTaskControl(running, "pause", humanPause);
    await wait(async () => (await task())?.status === "paused");
    // One chunk may already be in-flight at admission. Observe quiescence,
    // then a full interval with no further bytes, independently of model flags.
    let pausedSize = await stageSize(stage);
    await wait(async () => { await new Promise(resolve => setTimeout(resolve, 100)); const next = await stageSize(stage); const stable = next === pausedSize; pausedSize = next; return stable; });
    assert.ok(pausedSize > 0 && pausedSize <= bytes, `pause window elapsed: ${pausedSize}/${bytes}`);
    await new Promise(resolve => setTimeout(resolve, 600));
    assert.equal(await stageSize(stage), pausedSize, "Paused producer continued writing");
    assert.equal(await stageSize(`${destination}/large.bin`), null, "No partially copied public destination");
    await command("desktop.tasks.refresh", { target: owned });
    phase = `resume growth, humanPause:${humanPause}`;
    await ownedTaskControl(await task(), "resume", !humanPause);
    await wait(async () => (await stageSize(stage)) > pausedSize);
    const resumedSize = await stageSize(stage); assert.ok(resumedSize > pausedSize && resumedSize < bytes);
    await command("desktop.tasks.refresh", { target: owned });
    phase = `cancel settlement, humanPause:${humanPause}`;
    const resumed = await task(); assert.equal(resumed.status, "running");
    await ownedTaskControl(resumed, "cancel", !humanPause);
    const finished = await wait(async () => { const current = await task(); return current?.status === "cancelled" && current.metadata?.results?.[0]?.state === "cancelled" ? current : null; });
    assert.equal(await stageSize(stage), null, "Cancelled producer left staging bytes");
    assert.deepEqual(await readdir(destination), [], "Cancelled copy published a destination");
    const after = await stat(source);
    assert.deepEqual([after.ino, after.size, after.mtimeMs], [before.ino, before.size, before.mtimeMs]);
    assert.equal(await digestFile(source), beforeDigest, "Cancellation changed source bytes");
    physicalControls.push({ taskId: finished.id, pause: humanPause ? "mounted" : "semantic", resume: humanPause ? "semantic" : "mounted", cancel: humanPause ? "semantic" : "mounted", pausedBytes: pausedSize, resumedBytes: resumedSize, producerSettled: true, stageRemoved: true, sourcePreserved: true });
  }
}
try {
  const requestId = `tasks-${crypto.randomUUID()}`;
  const opened = await rpc("DesktopWindowRpc.openTransientSurface", { requestId, component: "tasks", requireIdle: true,
    expectedController: { surface: "shell:system_overlay", controllerInstanceId: host.controllerInstanceId, generation: host.generation }, deadlineMs: 120_000 });
  assert.equal(opened.success, true); owned = { requestId, generation: opened.generation };
  const first = await wait(async () => { const current = await state("desktop.tasks.state"); return current.active && current.readiness === "ready" ? current : null; });
  assert.deepEqual(first.target, owned); assert.match(first.history.revision, /^[0-9a-f]{64}$/u);
  assert.ok(first.tasks.items.every(item => !item.systemJob || !item.operations.some(operation => operation === "pause" || operation === "resume")));
  await assert.rejects(command("desktop.tasks.refresh", { target: { ...owned, generation: owned.generation + 1 } }), { code: "STALE_TARGET" });
  await command("desktop.tasks.refresh", { target: owned });
  const observed = await inspect();
  const observation = observed.results?.[0]?.data ?? observed;
  assert.equal(observation.unsupportedRootPauseButtons, false); assert.equal(observation.ready, true);
  // Refresh is always available in the header, not only on an error page.
  await inspect(true);
  await wait(async () => (await state("desktop.tasks.state")).readiness === "ready");
  if (ownedHistory || ownedControls) {
    unrelatedBaseline = (await taskList()).map(jobIdentity).sort((a, b) => a.id.localeCompare(b.id));
    if (ownedControls) assert.ok(unrelatedBaseline.every(job => ["completed", "failed", "cancelled"].includes(job.status)), "Refuse unrelated active producers");
    const home = (await rpc("FileManagerRpc.getUserDirectories", {})).home;
    assert.ok(typeof home === "string" && home.startsWith("/"));
    const name = `.appmage-tasks-fixture-${crypto.randomUUID()}`;
    assert.equal((await rpc("FileManagerRpc.createDirectory", { parentPath: home, name })).success, true);
    fixtureFolder = `${home}/${name}`;
    assert.equal((await rpc("FileManagerRpc.createDirectory", { parentPath: fixtureFolder, name: "destination" })).success, true);
    if (ownedControls) await cooperativeTransferProof();
    else {
    assert.equal((await rpc("FileManagerRpc.createFile", { parentPath: fixtureFolder, name: "owned.txt" })).success, true);
    const content = `owned-${crypto.randomUUID()}`;
    await rpc("FileManagerRpc.writeFile", { filePath: `${fixtureFolder}/owned.txt`, content });
    const accepted = await rpc("FileManagerRpc.copyOrMove", { sourcePaths: [`${fixtureFolder}/owned.txt`], targetDirectory: `${fixtureFolder}/destination`, isMove: false });
    assert.equal(accepted.success, true); assert.match(accepted.taskId, /^[0-9a-f-]{36}$/u); ownedJobs.add(accepted.taskId);
    const completed = await wait(async () => { const task = (await taskList()).find(item => item.id === accepted.taskId); return task?.status === "completed" ? task : null; });
    assert.deepEqual(completed.metadata.results.map(item => item.state), ["copied"]);
    assert.equal((await rpc("FileManagerRpc.readFile", { filePath: `${fixtureFolder}/destination/owned.txt`, encoding: "utf8" })).content, content);
    await command("desktop.tasks.refresh", { target: owned });
    await command("desktop.tasks.job.control", { target: owned, job: jobIdentity(completed), operation: "remove" });
    assert.equal((await taskList()).some(item => item.id === completed.id), false);
    }
    // Never invoke Clear History against the user's existing terminal records.
  }
  const again = await cli(["ui", "resolve", "--surface", "shell:system_overlay"]);
  assert.equal(again.controllerInstanceId, host.controllerInstanceId); assert.equal(again.generation, host.generation);
  passed = true;
} catch (error) {
  process.stderr.write(`${JSON.stringify({ passed: false, phase, code: error.code || null, failure: error.message, exactTarget: host, ownedJobIds: [...ownedJobs], physicalControls })}\n`);
  throw error;
} finally {
  try {
    if (owned) {
      const current = await state("desktop.overlay.state");
      assert.deepEqual(current.target, owned, "Never close a replacement popup");
      await command("desktop.tasks.refresh", { target: owned });
      await command("desktop.overlay.dismiss", owned);
      await wait(async () => !(await state("desktop.tasks.state")).active);
    }
    if (fixtureFolder) {
      for (const id of ownedJobs) {
        const task = (await taskList()).find(item => item.id === id);
        if (task && ["pending", "running", "paused"].includes(task.status)) {
          assert.equal((await rpc("TaskRunnerRpc.cancelTask", { id, expected: jobIdentity(task) })).success, true);
          await wait(async () => (await taskList()).find(item => item.id === id)?.metadata?.results?.every(item => ["cancelled", "failed", "copied"].includes(item.state)));
        }
        if (task?.type === "copy") await wait(async () => (await taskList()).find(item => item.id === id)?.metadata?.results?.length > 0, "owned copy producer settlement before fixture removal");
      }
      const removed = await rpc("FileManagerRpc.deletePaths", { paths: [fixtureFolder] });
      assert.equal(removed.success, true); assert.match(removed.taskId, /^[0-9a-f-]{36}$/u); ownedJobs.add(removed.taskId);
      await wait(async () => (await taskList()).some(item => item.id === removed.taskId && item.status === "completed"));
      const parent = fixtureFolder.slice(0, fixtureFolder.lastIndexOf("/"));
      assert.equal((await rpc("FileManagerRpc.listDirectory", { directoryPath: parent, showHidden: true })).files.some(item => item.name === fixtureFolder.slice(fixtureFolder.lastIndexOf("/") + 1)), false, "Owned fixture folder remains");
    }
    for (const id of ownedJobs) {
      const task = (await taskList()).find(item => item.id === id);
      if (task) assert.equal((await rpc("TaskRunnerRpc.removeTask", { id, expected: jobIdentity(task) })).success, true);
    }
    if (unrelatedBaseline) assert.deepEqual((await taskList()).filter(task => !ownedJobs.has(task.id)).map(jobIdentity).sort((a, b) => a.id.localeCompare(b.id)), unrelatedBaseline, "Unrelated history changed");
  } finally { await rm(directory, { recursive: true, force: true }); }
}
if (passed) process.stdout.write(`${JSON.stringify({ passed: true, cleanup: true, exactTarget: host,
  jobs: ["cold-discovery", "canonical-read", "shared-human-refresh", "root-capabilities", "stale-target", "exact-dismiss", ...(ownedHistory ? ["owned-copy-outcome", "owned-history-remove", "unrelated-history-preserved"] : []), ...(ownedControls ? ["cooperative-pause", "cooperative-resume", "cooperative-cancel", "mounted-control-parity", "physical-stage-effects", "unrelated-history-preserved"] : [])],
  physicalControls,
  scope: ownedControls ? "Owned 2GiB cooperative copy fixture only, preflight requires free-space budget; bounded1MiB setup memory, staged byte plateau/growth, cancellation settlement, source digest and exact history cleanup. No PID signal, global clear or native decisions." : ownedHistory ? "Only owned synthetic file/copy tasks and exact history removal. No global history clear, process signals or native decisions." : "Read-only canonical inventories and owned popup lifecycle. No history/job/decision mutation or process-effect qualification." })}\n`);
