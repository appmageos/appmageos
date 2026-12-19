// Root jobs in the Assistant's terminal. The waiter is the foreground command;
// Root1 runs the job on the same pty; Ctrl-C goes waiter -> OSC 633 "R" marker -> Root1.
import test from "node:test";
import assert from "node:assert/strict";
import { AgentTerminal } from "../src/server/ai/tools/AgentTerminal.js";

const OSC = (body) => `\u001b]633;${body}\u0007`;

function fakePty() {
  const out = new Map();
  const pty = {
    written: [], killed: [],
    create: async () => { const id = `s${out.size + 1}`; out.set(id, new Set()); setTimeout(() => pty.emit(id, OSC("D;0") + OSC("P;Cwd=/home/u")), 5); return id; },
    write: (id, data) => { pty.written.push({ id, data }); pty.onWrite?.(id, data); },
    onOutput: (id, fn) => { out.get(id).add(fn); return () => out.get(id).delete(fn); },
    onExit: () => () => {},
    kill: (id) => pty.killed.push(id),
    lastUserInputAt: () => 0,
    ttyPath: async () => "/dev/pts/9",
    emit: (id, data) => out.get(id)?.forEach((fn) => fn(data)),
  };
  return pty;
}

/** Plays the waiter: it starts (C), and finishes (D;code) when told. */
function playWaiter(pty) {
  pty.onWrite = (id, data) => {
    const m = data.match(/^\/usr\/lib\/appmage\/appmage-agent-root-wait ([a-f0-9]+) (\d+) (\S+)\r$/u);
    if (m) { pty.waiter = { id, rootId: m[1], timeout: Number(m[2]), what: Buffer.from(m[3], "base64").toString() }; setTimeout(() => pty.emit(id, OSC("C")), 5); }
    if (data === "\u0003" && pty.waiter) pty.emit(pty.waiter.id, OSC(`R;INT;${pty.waiter.rootId}`));
  };
  return (code, output = "") => pty.emit(pty.waiter.id, `${output}${OSC(`D;${code}`)}${OSC("P;Cwd=/home/u")}`);
}

test("a root job runs on the terminal's own pty and reports its exit like any job", async () => {
  const pty = fakePty();
  const finish = playWaiter(pty);
  const terminal = new AgentTerminal({ pty });
  const started = [];
  const run = terminal.runRoot("t1", {
    command: "pacman -S htop", timeoutSeconds: 1800,
    start: async (req) => { started.push(req); setTimeout(() => finish(0, "installed\r\n"), 10); },
    sendSignal: async () => {}, abandon: async () => {},
  }, { yieldMs: 2000 });
  const result = await run;
  assert.deepEqual(started, [{ id: pty.waiter.rootId, tty: "/dev/pts/9" }]);
  assert.match(pty.waiter.rootId, /^[a-f0-9]{24}$/u);
  assert.equal(pty.waiter.timeout, 1800);
  assert.equal(pty.waiter.what, "pacman -S htop");
  assert.equal(result.running, false);
  assert.equal(result.exitCode, 0);
  assert.match(result.output, /installed/u);
});

test("a long root job becomes a background job; Ctrl-C reaches it through Root1", async () => {
  const pty = fakePty();
  const finish = playWaiter(pty);
  const terminal = new AgentTerminal({ pty });
  const signals = [];
  const result = await terminal.runRoot("t1", {
    command: "pacman -Syu", timeoutSeconds: 600, start: async () => {},
    sendSignal: async (id, name) => { signals.push([id, name]); if (name === "INT") setTimeout(() => finish(130), 10); },
    abandon: async () => {},
  }, { yieldMs: 100 });
  assert.equal(result.running, true);
  const killed = await terminal.kill("t1", result.job_id);
  assert.deepEqual(signals, [[pty.waiter.rootId, "INT"]]);
  assert.equal(killed.exitCode, 130);
  assert.deepEqual(pty.killed, [], "the terminal stays open");
});

test("a root job that ignores Ctrl-C is stopped with TERM, then KILL, never left running", async () => {
  const pty = fakePty();
  const finish = playWaiter(pty);
  const terminal = new AgentTerminal({ pty });
  const signals = [];
  const result = await terminal.runRoot("t1", {
    command: "stubborn", timeoutSeconds: 600, start: async () => {},
    sendSignal: async (_id, name) => { signals.push(name); if (name === "TERM") setTimeout(() => finish(143), 10); },
    abandon: async () => {},
  }, { yieldMs: 100 });
  const killed = await terminal.kill("t1", result.job_id);
  assert.deepEqual(signals, ["INT", "TERM"]);
  assert.equal(killed.exitCode, 143);
});

test("if Root1 refuses to start it, the waiter is released and the error is returned", async () => {
  const pty = fakePty();
  const finish = playWaiter(pty);
  const terminal = new AgentTerminal({ pty });
  const abandoned = [];
  await assert.rejects(terminal.runRoot("t1", {
    command: "x", timeoutSeconds: 60,
    start: async () => { throw new Error("administrator elevation is required"); },
    sendSignal: async () => {}, abandon: async (id) => { abandoned.push(id); setTimeout(() => finish(126), 5); },
  }), /elevation is required/u);
  assert.deepEqual(abandoned, [pty.waiter.rootId]);
  assert.equal(terminal.list("t1")[0].running, false);
});

test("a marker naming another job, or an unknown signal, is ignored", async () => {
  const pty = fakePty();
  const finish = playWaiter(pty);
  const terminal = new AgentTerminal({ pty });
  const signals = [];
  const result = await terminal.runRoot("t1", { command: "x", timeoutSeconds: 60, start: async () => {}, sendSignal: async (...a) => signals.push(a), abandon: async () => {} }, { yieldMs: 50 });
  pty.emit(pty.waiter.id, OSC("R;INT;ffffffffffffffffffffffff") + OSC(`R;HUP;${pty.waiter.rootId}`));
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(signals, []);
  finish(0);
  assert.equal((await terminal.read("t1", result.job_id, { waitMs: 500 })).exitCode, 0);
});
