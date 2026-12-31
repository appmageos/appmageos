// One owned app window for a live contract script: open it, run its commands, read its states, close it.
// Every call names the exact controller and generation, so a window of the person is never touched.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { semanticResult } from "./appmage-live-lib.mjs";
import { closeOwnedAppFixture } from "./owned-app-fixture.mjs";

export const exec = promisify(execFile);
export const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
export const GATES = Object.freeze(["semantic", "human-binding", "verification", "negative", "lifecycle", "cleanup"]);

/** Asks until `check` gives something true. */
export async function until(check, what, { timeout = 20_000, every = 250 } = {}) {
  const deadline = Date.now() + timeout;
  for (let last; ; await pause(every)) {
    if ((last = await check())) return last;
    if (Date.now() >= deadline) throw new Error(`Timed out: ${what}`);
  }
}

export async function openOwnedWindow({ appId, uid }) {
  assert.match(uid || "", /^\d+$/u, "Explicit session UID required");
  const windowInstanceId = `live-contract-${crypto.randomUUID()}`;
  let target;

  async function cli(args, { timeout = 45_000 } = {}) {
    try {
      return JSON.parse((await exec("os-cfg", [...args, "--uid", uid], { timeout, maxBuffer: 4 * 1024 * 1024 })).stdout);
    } catch (cause) {
      let answer;
      try { answer = JSON.parse(cause.stdout); } catch { /* no answer in words */ }
      const step = answer?.results?.find(item => item.ok === false);
      throw Object.assign(new Error(step?.error || cause.stderr || cause.message), { code: step?.code || answer?.code });
    }
  }
  const rpc = (method, params = {}) => cli(["rpc", "call", method, "--params-base64", Buffer.from(JSON.stringify(params)).toString("base64url")]);
  const surfaces = () => cli(["ui", "surfaces"]);
  const once = async (id, input, at) => semanticResult(await cli(["ui", "semantic", JSON.stringify(at), "command", id, "--value", JSON.stringify(input)]), at, id).data;
  /** A click goes on after `press` came back; the app takes the next command when that has ended. */
  async function command(id, input = {}, at = target) {
    for (const deadline = Date.now() + 20_000; ; await pause(250)) {
      try { return await once(id, input, at); } catch (error) {
        if (!/COMMAND_BUSY|has not settled/u.test(`${error.code} ${error.message}`) || Date.now() > deadline) throw error;
      }
    }
  }

  /** Runs `code`, a function body, on the surface of one controller. */
  async function evaluate(code, { controllerInstanceId, generation }) {
    // Its own folder each time: the clean-up still reads from the desktop after the window is closed.
    const folder = await mkdtemp("/tmp/appmage-live-contract-"), file = `${folder}/step.js`;
    let answer;
    try {
      await writeFile(file, code);
      answer = await cli(["ui", "eval", file, "--surface", controllerInstanceId]);
    } finally { await rm(folder, { recursive: true, force: true }); }
    if (!Array.isArray(answer?.results)) return answer;   // os-cfg prints the bare answer of a step that went well
    assert.equal(answer.ok, true);
    assert.equal(answer.generation, generation, "STALE_TARGET: generation changed");
    return answer.results[0].value;
  }

  return {
    rpc, command,
    /** Runs in the desktop itself: for what the app keeps in the storage that both share, before and after the window. */
    async onDesktop(code) {
      const desktops = (await surfaces()).filter(item => item.surface === "desktop" && item.readinessPhase === "ready");
      assert.equal(desktops.length, 1, "one ready desktop");
      return evaluate(code, desktops[0]);
    },
    /** Reads in the only window of another app, one that the run itself brought up. */
    async inOnly(other, code) {
      const found = await until(async () => { const all = (await surfaces()).filter(item => item.appId === other); return all.length === 1 && all[0].readinessPhase === "ready" && all[0]; }, `one ready window of ${other}`);
      return evaluate(code, found);
    },
    async open() {
      assert.ok(!(await surfaces()).some(item => item.appId === appId), `PREFLIGHT_DIRTY: ${appId} is open already`);
      await rpc("DesktopAppRegistryRpc.launchApp", { id: appId, startupIntent: "new", windowInstanceId });
      const ready = await until(async () => {
        const matches = (await surfaces()).filter(item => item.appId === appId && item.windowInstanceId === windowInstanceId);
        assert.ok(matches.length <= 1, "AMBIGUOUS_TARGET");
        return matches[0]?.readinessPhase === "ready" && matches[0];
      }, `${appId} to become ready`);
      target = Object.fromEntries(["appId", "surfaceKind", "surface", "windowInstanceId", "controllerInstanceId", "generation"].map(key => [key, ready[key]]));
      return target;
    },
    read: async id => (await command("app.state.read", { id })).value,
    /** Runs in the window; `code` is a function body whose answer comes back. */
    get target() { return target; },
    inWindow: code => evaluate(code, target),
    /** A click on a rendered button, found by its command and, when given, its focus key. */
    async press(commandId, focusKey = null) {
      const found = await this.inWindow(`const all = [...document.querySelectorAll("[data-command]")].filter(item => item.dataset.command === ${JSON.stringify(commandId)} && (${JSON.stringify(focusKey)} === null || item.dataset.focusKey === ${JSON.stringify(focusKey)}));
        if (all.length === 1 && !all[0].disabled) all[0].click();
        return { count: all.length, disabled: all[0]?.disabled === true };`);
      assert.deepEqual(found, { count: 1, disabled: false }, `one usable button for ${commandId}`);
    },
    refused: (id, input, code) => assert.rejects(command(id, input), error => { assert.equal(error.code, code, `${id}: ${error.message}`); return true; }),
    staleRefused: id => assert.rejects(command(id, {}, { ...target, generation: target.generation + 999 }), /generation changed|STALE_TARGET/iu),
    close: () => closeOwnedAppFixture({ appId, windowInstanceId, listWindows: () => rpc("DesktopWindowRpc.listWindows"), surfaces, rpc })
  };
}

/** Runs `work`, then every clean-up step in turn, each one even when another failed. Only then is a pass written. */
export async function qualified({ app, work, cleanup }) {
  const done = new Set(), problems = [];
  let failure = null;
  try { await work(job => done.add(job)); } catch (error) { failure = error; }
  for (const [name, step] of cleanup) { try { await step(); } catch (error) { problems.push(`${name}: ${error.message}`); } }
  if (failure || problems.length) {
    process.stderr.write(`${JSON.stringify({ passed: false, app, failure: failure && String(failure.stack || failure).slice(0, 1500), done: [...done], cleanupProblems: problems })}\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`${JSON.stringify({ passed: true, app, qualification: { cleanup: true, exactTarget: true, gates: [...GATES], jobs: [...done] } })}\n`);
}
