// A program that ends, or closes its input, before it has read what the server gives it is a failure of that one call:
// its caller hears of it, and nothing is left as an uncaught error. The same for a program that is not there.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SealedKeyFile } from "../src/server/helpers/sealed-key-file.js";
import { PersistentShellSession } from "../src/server/ai/tools/PersistentShellSession.js";
import { ClaudeCodeAdapter } from "../src/server/ai/runtimes/ClaudeCodeAdapter.js";
import { CodexCliAdapter } from "../src/server/ai/runtimes/CodexCliAdapter.js";
import { AgentToolRegistry } from "../src/server/ai/tools/AgentToolRegistry.js";
import AIAgentService from "../src/server/services/AIAgentService.js";
import PtySessionService from "../src/server/services/PtySessionService.js";
import AudioEngineService from "../src/server/services/AudioEngineService.js";
import { runProcess } from "../../studio/src/server/render/MediaProbe.js";

const quietLog = { info() {}, warn() {}, error() {}, debug() {} };
const MORE_THAN_A_PIPE_HOLDS = 2_000_000;
const pause = (ms) => new Promise((done) => setTimeout(done, ms));

/** Runs RUN with stand-in programs of the given names, each closing its input at once; what nobody caught must be nothing. */
async function heard(programs, run) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "child-input-")), before = process.env.PATH, uncaught = [];
  const note = (error) => uncaught.push(error.code || error.message);
  for (const [name, end] of Object.entries(programs)) { await writeFile(path.join(dir, name), `#!/bin/sh\nexec 0<&-\n${end}\n`); await chmod(path.join(dir, name), 0o755); }
  process.env.PATH = `${dir}:${before}`;
  process.on("uncaughtException", note);
  try {
    await run(dir);
    await pause(100);
    assert.deepEqual(uncaught, []);
  } finally {
    process.env.PATH = before;
    process.off("uncaughtException", note);
    await rm(dir, { recursive: true, force: true });
  }
}

for (const [how, end] of [["with an error", "exit 1"], ["as if all were well", "exit 0"]]) {
  test(`the keyring's program that ends ${how} without reading its input is a failure of that call`, () => heard({ "systemd-creds": end }, async (dir) => {
    const key = new SealedKeyFile(path.join(dir, "k"), { log: quietLog, delays: [] });
    await assert.rejects(key.run(["encrypt"], Buffer.alloc(MORE_THAN_A_PIPE_HOLDS)));
  }));
}

test("a shell of the Assistant that no longer reads ends with its own exit code", () => heard({ shell: "sleep 0.3; exit 3" }, async (dir) => {
  const session = new PersistentShellSession({ cwd: dir, env: {}, command: [path.join(dir, "shell")] });
  await pause(100);
  assert.equal((await session.run(`echo ${"x".repeat(MORE_THAN_A_PIPE_HOLDS)}`, { timeoutMs: 5000 })).exitCode, 3);
}));

test("Studio's program that ends early answers with its exit code", () => heard({ tool: "exit 4" }, async (dir) => {
  assert.equal((await runProcess(path.join(dir, "tool"), [], { input: Buffer.alloc(MORE_THAN_A_PIPE_HOLDS) })).code, 4);
}));

test("a sound stream whose player has ended takes no more", () => heard({ "pw-play": "exit 1" }, async () => {
  const engine = Object.assign(Object.create(AudioEngineService.prototype), { activeSessions: new Map() });
  Object.defineProperty(engine, "log", { value: quietLog });
  const stream = engine.createPcmStream();
  stream.write(Buffer.alloc(MORE_THAN_A_PIPE_HOLDS));
  await pause(100);
  stream.write(Buffer.alloc(10));
  stream.end();
}));

for (const Adapter of [ClaudeCodeAdapter, CodexCliAdapter]) for (const missing of [false, true]) {
  test(`${Adapter.name}: a runtime that ${missing ? "is not there" : "ends before it reads the prompt"} ends the turn with a failure`, () => heard({ runtime: "exit 5" }, async (dir) => {
    const adapter = new Adapter({}, { accountId: "a", providerId: "p", boxArguments: async () => ["--remote=false", "exec"],
      permissionService: { mayWorkAlone: async () => true }, spawn: (_program, _args, options) => spawn(path.join(dir, missing ? "nothing" : "runtime"), [], options) });
    const turn = await Promise.race([adapter.executeTurn({ threadId: "t", prompt: "x".repeat(MORE_THAN_A_PIPE_HOLDS) }), pause(5000).then(() => "hangs")]);
    assert.equal(turn.exitCode, missing ? 127 : 5, JSON.stringify(turn));
    // What the person reads then: an answer in words, not an empty one.
    const agent = Object.assign(Object.create(AIAgentService.prototype), { appServer: { getService: async () => null } });
    assert.match((await agent._runtimeTurn({ executeTurn: async () => turn }, {})).content, /ended without an answer/u);
  }));
}

test("a runtime that runs is not taken for ended by an error about a signal", () => heard({ runtime: "sleep 0.3; exit 0" }, async (dir) => {
  const adapter = new CodexCliAdapter({}, { accountId: "a", providerId: "p", boxArguments: async () => ["--remote=false", "exec"], spawn: (_program, _args, options) => spawn(path.join(dir, "runtime"), [], options) });
  const proc = await adapter.spawnProcess([]);
  proc.emit("error", Object.assign(new Error("kill"), { code: "EPERM" }));
  assert.equal(adapter.activeProcesses.has(proc), true);
  assert.deepEqual(await proc.ended, { code: 0, error: null });
}));

for (const what of ["program", "folder"]) {
  test(`a shell of the Assistant whose ${what} is not there says so at once`, () => heard({ shell: "exit 0" }, async (dir) => {
    let released = 0;
    const session = new PersistentShellSession({ cwd: what === "folder" ? path.join(dir, "gone") : dir, env: {}, command: [path.join(dir, what === "program" ? "gone" : "shell")], onDestroy: () => { released += 1; } });
    const answer = await session.run("true", { timeoutMs: 3000 });
    assert.deepEqual([answer.exitCode, answer.timedOut, released, session.alive], [127, false, 1, false]);
    // The program is started by /bin/sh (person-program.js), which names it in its own words; without the folder nothing starts.
    assert.match(answer.stderr, what === "program" ? /gone: (?:not found|No such file or directory)|gone: cannot execute/u : /could not be started \(ENOENT\)/u);
  }));
}

test("a monitor whose sandbox is not there ends, and gives its sandbox back", () => heard({}, async (dir) => {
  const given = [];
  const registry = Object.assign(Object.create(AgentToolRegistry.prototype), { _sandboxPlanFor: async () => ({}),
    _sandboxInstance: () => ({ prepare: async () => ({ shell: path.join(dir, "gone"), id: "s" }), release: async (id) => given.push(id) }) });
  const { exited } = await registry.spawnSandboxed("t", "true", { profile: {}, homeDir: dir });
  assert.notEqual(await exited, 0);
  await pause(20);
  assert.deepEqual(given, ["s"]);
}));

test("a terminal whose helper is not there ends", () => heard({}, async (dir) => {
  const service = Object.assign(Object.create(PtySessionService.prototype), { ptyHelperPath: path.join(dir, "gone") });
  Object.defineProperty(service, "log", { value: quietLog });
  const ends = [];
  const terminal = service.spawnPtyHelper({ shell: "/bin/sh", cwd: dir, cols: 80, rows: 24, user: { uid: 1, gid: 1 }, env: {} });
  terminal.onExit((event) => ends.push(event.shellExitConfirmed));
  await pause(200);
  assert.deepEqual(ends, [false]);
  assert.equal((await terminal.close({ waitMs: 1000 })).state, "unknown");
}));
