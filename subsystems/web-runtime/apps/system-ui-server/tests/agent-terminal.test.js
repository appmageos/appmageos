// The Assistant's shell on real terminal sessions -- completion by shell-integration
// markers, background jobs, typing into them, never answering password prompts, pausing while
// the person types, Ctrl-C then kill.
import { test } from "node:test";
import assert from "node:assert/strict";
import { AgentTerminal, cleanTerminalOutput, applyTerminalText } from "../src/server/ai/tools/AgentTerminal.js";

const C = "\u001b]633;C\u0007";
const D = (code) => `\u001b]633;D;${code}\u0007`;
const P = (cwd) => `\u001b]633;P;Cwd=${cwd}\u0007`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A fake PTY: `script(sessionId, written)` decides what the "shell" prints back. */
function fakePty(script) {
  const out = new Map();
  const exits = new Map();
  const writes = [];
  let n = 0;
  const userTyped = new Map();
  const emit = (id, data) => out.get(id)?.(data);
  return {
    writes, userTyped, emit,
    killed: [],
    async create(threadId, title) { const id = `s${++n}`; writes.push([id, `#create ${title}`]); return id; },
    write(id, data) {
      writes.push([id, data]);
      if (data.includes("__appmage_pc")) { setTimeout(() => emit(id, `${D(0)}${P("/home/k")}$ `), 1); return; }
      script(id, data, (text) => setTimeout(() => emit(id, text), 1));
    },
    onOutput(id, fn) { out.set(id, fn); return () => out.delete(id); },
    onExit(id, fn) { exits.set(id, fn); return () => exits.delete(id); },
    kill(id) { this.killed.push(id); exits.get(id)?.({}); },
    lastUserInputAt(id) { return userTyped.get(id) || 0; },
  };
}

test("a quick command returns its output and exit code, without the echoed command line or escape codes", async () => {
  const pty = fakePty((id, data, say) => {
    if (data === "ls /nope\r") say(`ls /nope\r\n${C}\u001b[31mls: cannot access '/nope'\u001b[0m\r\n${D(2)}${P("/home/k")}$ `);
  });
  const term = new AgentTerminal({ pty });
  const result = await term.run("t1", "ls /nope");
  assert.equal(result.running, false);
  assert.equal(result.exitCode, 2);
  assert.equal(result.output, "ls: cannot access '/nope'");
  assert.equal(result.cwd, "/home/k");
});

test("a long command becomes a background job: yield, type into it, finish, and the thread is woken", async () => {
  const finished = [];
  const pty = fakePty((id, data, say) => {
    if (data.startsWith("./install.sh")) say(`./install.sh\r\n${C}Continue? [y/N] `);
    if (data === "y\r") say("y\r\ninstalling...\r\ndone\r\n" + D(0));
  });
  const term = new AgentTerminal({ pty, onJobFinished: (job) => finished.push(job.id) });
  const first = await term.run("t1", "./install.sh", { yieldMs: 50 });
  assert.equal(first.running, true);
  assert.match(first.output, /Continue\? \[y\/N\]/u);
  const after = await term.write("t1", first.job_id, { text: "y", keys: ["enter"], waitMs: 200 });
  assert.equal(after.running, false);
  assert.equal(after.exitCode, 0);
  assert.match(after.output, /done/u);
  assert.deepEqual(finished, [], "already collected by the agent: no wake-up needed");
});

test("a background job that finishes unattended wakes the thread", async () => {
  const finished = [];
  let finish;
  const pty = fakePty((id, data, say) => { if (data.startsWith("sleep")) finish = () => say(`${D(0)}`); });
  const term = new AgentTerminal({ pty, onJobFinished: (job) => finished.push([job.threadId, job.exitCode]) });
  const job = await term.run("t1", "sleep 60", { yieldMs: 30 });
  assert.equal(job.running, true);
  finish();
  await sleep(20);
  assert.deepEqual(finished, [["t1", 0]]);
});

test("a busy session means the next command gets its own terminal", async () => {
  const pty = fakePty((id, data, say) => { if (data === "echo hi\r") say(`echo hi\r\n${C}hi\r\n${D(0)}`); });
  const term = new AgentTerminal({ pty });
  await term.run("t1", "tail -f log", { yieldMs: 20 });
  const quick = await term.run("t1", "echo hi");
  assert.equal(quick.output, "hi");
  assert.deepEqual(pty.writes.filter(([, d]) => d.startsWith("#create")).map(([, d]) => d), ["#create Assistant", "#create Assistant · 2"]);
});

test("password prompts are never answered by the agent; Ctrl-C is still allowed", async () => {
  const pty = fakePty((id, data, say) => { if (data.startsWith("ssh")) say(`ssh host\r\n${C}alex@host's password: `); });
  const term = new AgentTerminal({ pty });
  const job = await term.run("t1", "ssh host", { yieldMs: 2000 });
  assert.equal(job.waitingForSecret, true, "returns as soon as the secret prompt appears, not after the full yield");
  const typed = await term.write("t1", job.job_id, { text: "hunter2", keys: ["enter"] });
  assert.equal(typed.refused, true);
  assert.ok(!pty.writes.some(([, d]) => d.includes("hunter2")));
  await term.write("t1", job.job_id, { keys: ["ctrl-c"], waitMs: 10 });
  assert.ok(pty.writes.some(([, d]) => d === "\u0003"));
});

test("agent input pauses while the person is typing in the same terminal", async () => {
  const pty = fakePty(() => {});
  const term = new AgentTerminal({ pty });
  const job = await term.run("t1", "python3", { yieldMs: 20 });
  pty.userTyped.set("s1", Date.now());
  const typed = await term.write("t1", job.job_id, { text: "print(1)", keys: ["enter"] });
  assert.equal(typed.refused, true);
  assert.match(typed.reason, /typing/u);
});

test("kill: Ctrl-C first, then the session is closed if the job ignores it", async () => {
  const pty = fakePty(() => {});
  const term = new AgentTerminal({ pty });
  const job = await term.run("t1", "stubborn", { yieldMs: 20 });
  const killed = await term.kill("t1", job.job_id);
  assert.equal(killed.killed, true);
  assert.equal(killed.running, false);
  assert.deepEqual(pty.killed, ["s1"]);
});

test("jobs belong to their thread", async () => {
  const pty = fakePty(() => {});
  const term = new AgentTerminal({ pty });
  const job = await term.run("t1", "top", { yieldMs: 10 });
  await assert.rejects(term.read("t2", job.job_id), { code: "JOB_NOT_FOUND" });
});

test("multi-line commands are sent as one line, so they finish as one command", async () => {
  const pty = fakePty(() => {});
  const term = new AgentTerminal({ pty });
  await term.run("t1", "for i in 1 2; do\n  echo $i\ndone", { yieldMs: 10 });
  const sent = pty.writes.find(([, d]) => d.includes("base64 -d"))[1];
  assert.equal(sent.split("\r").length, 2, "a single line plus the Enter");
});

test("cleanTerminalOutput strips colour, OSC and carriage returns", () => {
  assert.equal(cleanTerminalOutput("\u001b[1;32mok\u001b[0m\r\n\u001b]0;title\u0007x"), "ok\nx");
});

test("a job finishing while the agent waits on it in shell_read_output does not also wake the thread", async () => {
  const finished = [];
  let finish;
  const pty = fakePty((id, data, say) => { if (data.startsWith("loop")) { say(`loop\r\n${C}tick 1\r\n`); finish = () => say(`tick 8\r\n${D(0)}`); } });
  const term = new AgentTerminal({ pty, onJobFinished: (job) => finished.push(job.id) });
  const job = await term.run("t1", "loop", { yieldMs: 30 });
  const reading = term.read("t1", job.job_id, { waitMs: 2000 });
  setTimeout(() => finish(), 20);
  const result = await reading;
  assert.equal(result.exitCode, 0);
  assert.deepEqual(finished, []);
});

test("Interrupt now during shell_read_output stops the job itself, and does not wake the thread", async () => {
  const finished = [];
  const pty = fakePty((id, data, say) => { if (data.startsWith("sleep")) say(`sleep 90\r\n${C}`); });
  const term = new AgentTerminal({ pty, onJobFinished: (job) => finished.push(job.id) });
  const job = await term.run("t1", "sleep 90", { yieldMs: 20 });
  const controller = new AbortController();
  const reading = term.read("t1", job.job_id, { waitMs: 5000, signal: controller.signal });
  setTimeout(() => controller.abort(), 20);
  const result = await reading;
  assert.equal(result.interrupted, true);
  assert.equal(result.running, false);
  assert.ok(pty.writes.some(([, d]) => d === "\u0003"), "Ctrl-C sent");
  assert.deepEqual(pty.killed, ["s1"], "closed when Ctrl-C did not stop it");
  assert.deepEqual(finished, []);
});

test("a progress bar redrawn with \\r is kept as its last state, not one line per redraw", () => {
  const bar = Array.from({ length: 20 }, (_, i) => `\rprogress ${(i + 1) * 5}%`).join("") + "\r\ndone\n";
  assert.equal(cleanTerminalOutput(bar), "progress 100%\ndone\n");
  assert.equal(cleanTerminalOutput("a\r\nb\r\n"), "a\nb\n");
});

test("pagers never wait for a key in the Assistant's terminal", async () => {
  const pty = fakePty(() => {});
  const terminal = new AgentTerminal({ pty });
  await terminal.run("t1", "true", { yieldMs: 50 }).catch(() => {});
  const init = pty.writes.find(([, data]) => data.includes("PS0="))?.[1] || "";
  for (const name of ["PAGER=cat", "GIT_PAGER=cat", "MANPAGER=cat", "SYSTEMD_PAGER=cat"]) assert.ok(init.includes(name), name);
});

test("a progress bar arriving in many chunks stays one line, and \\r\\n split across chunks is a newline", () => {
  let state = { text: "", pendingCR: false };
  for (let i = 1; i <= 20; i++) state = applyTerminalText(state.text, `\rprogress ${i * 5}%`, state.pendingCR);
  state = applyTerminalText(state.text, "\r", state.pendingCR);
  state = applyTerminalText(state.text, "\ndone\r", state.pendingCR);
  state = applyTerminalText(state.text, "\n", state.pendingCR);
  assert.equal(state.text, "progress 100%\ndone\n");
});

test("each Assistant terminal tab names its conversation", async () => {
  const { terminalTabTitle } = await import("../src/server/ai/tools/AgentToolRegistry.js");
  assert.equal(terminalTabTitle("Assistant", "Tidy Downloads"), "Assistant · Tidy Downloads");
  assert.equal(terminalTabTitle("Assistant · 2", "New Chat"), "Assistant · 2");
  assert.equal(terminalTabTitle("Assistant", null), "Assistant");
  assert.equal(terminalTabTitle("Assistant", "x".repeat(50)).length, "Assistant · ".length + 32);
});
