// What a terminal would end if it closed now (terminal docs/usage.md, "Closing a tab or window"), with the REAL PTY
// helper and real shells. Closing a tab ended the program in it without a word.
import nodeTest from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import PtySessionService from "../src/server/services/PtySessionService.js";
import { runningTerminalPrograms, TERMINAL_MARK } from "../src/server/helpers/terminal-programs.js";

const HELPER = fileURLToPath(new URL("../../../pty-helper/target/release/appmage-pty-helper", import.meta.url));
// The helper is built in the builder container. A plain test run (scripts/test-all.sh) names these tests as skipped;
// with APPMAGE_REQUIRE_PTY_HELPER=1 a missing helper is an error.
if (!fs.existsSync(HELPER) && process.env.APPMAGE_REQUIRE_PTY_HELPER) throw new Error(`PTY helper binary missing at ${HELPER}: run \`just pty-helper build\` first`);
const test = fs.existsSync(HELPER) ? nodeTest : nodeTest.skip;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function withTerminal(run, options = {}, environment = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "appmage-pty-running-"));
  const alice = { username: "alice", uid: process.getuid(), gid: process.getgid(), home };
  const service = Object.assign(Object.create(PtySessionService.prototype), {
    sessions: new Map(), restoreLayout: new Map(), streamTokens: new Map(), disconnectTimers: new Map(), persistQueues: new Map(),
    appServer: { io: { sockets: { sockets: new Map() } } }, log: { info() {}, warn() {}, error() {} },
    identity: { resolveUserByName: () => alice }, assertUser() {}, getSettings: async () => ({ closeBehavior: "keep-until-logout" }),
    profileFor: async () => ({}), resolveShell: async () => "/bin/bash", resolveCwd: async () => home, persistState: async () => {},
    buildEnvironment: () => ({ PS1: "$ ", HOME: home, ...environment }), ownerKey: (user) => `unix:${user.uid}`, ptyHelperPath: HELPER
  });
  const { id } = await service.createSession(alice, "window-1", options);
  const session = service.sessions.get(id);
  const running = async () => (await service.runningPrograms(alice, { socketId: "window-1" }))[0] || null;
  /** Waits until the answer is this program (null: idle) and stays so. */
  const settles = async (program) => {
    let seen;
    for (let calm = 0, end = Date.now() + 30_000; Date.now() < end && calm < 4; await wait(100)) {
      seen = (await running())?.program ?? null;
      calm = seen === program ? calm + 1 : 0;
      if (calm === 4) return;
    }
    assert.fail(`expected ${program}, saw ${seen}`);
  };
  try {
    await settles(null);
    await run({ service, alice, session, running, settles, type: (text) => session.process.write(text) });
  } finally {
    service.killSession(session);
    fs.rmSync(home, { recursive: true, force: true });
  }
}

test("a shell at its prompt is idle; a program in the foreground is named, and gone when it ends", () => withTerminal(async ({ type, settles }) => {
  type("sleep 6881\n");
  await settles("sleep");
  type("\x03");
  await settles(null);
}));

test("a shell inside the shell is idle too; a script and a pipeline are programs", () => withTerminal(async ({ type, settles }) => {
  type("bash --norc\n");
  await wait(300);
  await settles(null);
  type("sh -c 'sleep 6882; true'\n");
  await settles("sleep");
  type("\x03");
  await settles(null);
  type("sleep 6883 | cat\n");
  await wait(300);
  await settles("sleep");
  type("\x03");
}));

test("a stopped program counts, a job put in the background does not", () => withTerminal(async ({ type, settles }) => {
  type("sleep 6884 &\n");
  await wait(300);
  await settles(null);
  type("kill %1\nsleep 6885\n");
  await settles("sleep");
  type("\x1a");
  await wait(300);
  await settles("sleep");
  type("kill -KILL %%\n");
  await settles(null);
}));

test("the window takes a program along only when its tab ends with it and no other window shows it", async () => {
  await withTerminal(async ({ type, settles, running }) => {
    type("sleep 6886\n");
    await settles("sleep");
    assert.equal((await running()).endsWithWindow, false, "kept until log out");
  });
  await withTerminal(async ({ type, settles, running, session }) => {
    type("sleep 6887\n");
    await settles("sleep");
    assert.equal((await running()).endsWithWindow, true);
    session.sockets.add("window-2");
    assert.equal((await running()).endsWithWindow, false);
  }, { closeBehavior: "terminate-on-close" });
});

test("a Box's programs are found by their mark; a Box that cannot be seen counts as running something", async () => {
  const id = "4df64823-c28b-4296-a770-c8569a052c05";
  await withTerminal(async ({ type }) => {
    const seen = async () => (await runningTerminalPrograms([{ id, helperPid: 0, box: true }])).get(id);
    assert.equal(await seen(), undefined, "its shell is idle");
    type("sleep 6888\n");
    for (let turn = 0; turn < 30 && await seen() !== "sleep"; turn += 1) await wait(100);
    assert.equal(await seen(), "sleep");
  }, {}, { [TERMINAL_MARK]: id });
  assert.equal((await runningTerminalPrograms([{ id: "elsewhere", helperPid: 0, box: true }])).get("elsewhere"), "");
});

test("TerminalRpc.closeSession ends a running program only when told to", async () => {
  const { default: TerminalRpc } = await import("../src/server/rpc/TerminalRpc.js");
  await withTerminal(async ({ service, alice, session, type, settles }) => {
    const rpc = Object.assign(Object.create(TerminalRpc.prototype), { serviceAndUser: async () => ({ service, user: alice }) });
    type("sleep 6889\n");
    await settles("sleep");
    assert.deepEqual(await rpc.closeSession({ sessionId: session.id }), { success: false, code: "PROGRAM_RUNNING", program: "sleep" });
    assert.ok(service.sessions.has(session.id));
    assert.equal((await rpc.closeSession({ sessionId: session.id, endProgram: true })).success, true);
    assert.ok(!service.sessions.has(session.id));
  });
  await withTerminal(async ({ service, alice, session }) => {
    const rpc = Object.assign(Object.create(TerminalRpc.prototype), { serviceAndUser: async () => ({ service, user: alice }) });
    assert.equal((await rpc.closeSession({ sessionId: session.id })).success, true, "an idle shell just closes");
  });
});
