// 2026-12-09 (default VM, showcase b0b): "What's using the most memory?" on a voice call was
// handed to a background agent as the turn's first action. The call said "I've started checking",
// and the sub-agent subscribed to the metrics stream, polled it and re-read the same result for
// 22 steps (97 s): the read RPCs returned an empty or stale snapshot unless someone subscribed.
// A question is answered on the call from a read; background agents have a step budget; the
// system reads sample what is so now.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentToolLoop, questionHandedOff, SUBAGENT_MAX_ITERATIONS, SUBAGENT_WRAP_UP_STEPS, SUBAGENT_WRAP_UP_NOTE } from "../src/server/ai/tools/AgentToolLoop.js";
import SystemMetricsService from "../src/server/services/SystemMetricsService.js";

const fakeLog = () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} });
const fakeAppServer = () => ({ getService: async () => null, io: { emit: () => {} } });
const tmpHome = () => fs.mkdtempSync(path.join(os.tmpdir(), "appmage-voice-question-"));

test("a question on a call is not handed over before anything was read; long work still is", () => {
  for (const said of ["What's using the most memory?", "Summarize the email from Ana", "What did Kiran ask on WhatsApp?", "What's my latest email about?"]) {
    assert.match(questionHandedOff("spawn_agent", { voiceMode: true, userText: said }) || "", /answer it now from a read/u, said);
  }
  for (const said of ["Compare the three cheapest flights to Goa", "Research the best budget laptops", "Go through all my unread emails and draft replies", "Make me a pomodoro widget", "Clean up my downloads folder"]) {
    assert.equal(questionHandedOff("spawn_agent", { voiceMode: true, userText: said }), null, said);
  }
  const said = "What's using the most memory?";
  assert.equal(questionHandedOff("spawn_agent", { voiceMode: false, userText: said }), null, "typed turns decide for themselves");
  assert.equal(questionHandedOff("spawn_agent", { voiceMode: true, userText: said, looked: true }), null, "refused once per turn");
  assert.equal(questionHandedOff("spawn_agent", { voiceMode: true, userText: said, record: [{ tool: "find", change: false, ok: true }] }), null, "after a read it may go");
  assert.equal(questionHandedOff("spawn_agent", { voiceMode: true, userText: said, handOver: "secrets generate" }), null, "a command the call cannot run hands over");
  assert.equal(questionHandedOff("os_rpc_call", { voiceMode: true, userText: said }), null);
});

test("a voice turn that hands a question over first is told to read it, then answers on the call", async () => {
  const seen = [];
  const replies = [
    { message: { role: "assistant", content: null, tool_calls: [{ id: "c1", function: { name: "os", arguments: JSON.stringify({ cmd: "agent spawn", args: { task: "Check what is using the most memory and report" } }) } }] } },
    { message: { role: "assistant", content: "Your browser is using the most, about two gigabytes." } },
  ];
  const inference = { chat: async (_p, _m, messages) => { seen.push(messages.map((m) => ({ ...m }))); return replies[seen.length - 1]; } };
  const loop = new AgentToolLoop(fakeAppServer(), inference, fakeLog());
  loop._decide = () => ({ decision: "allow", source: "profile" });
  let spawned = false;
  loop.toolRegistry.executeTool = async (name) => { if (name === "spawn_agent") spawned = true; return { ok: true }; };
  const outcome = await loop.startTurn(
    { threadId: "avatar-live", config: { provider: "openai", model: "x", systemPrompt: "be helpful" }, history: [], homeDir: tmpHome(), voiceMode: true },
    "What's using the most memory?",
  );
  assert.equal(spawned, false, "the hand-over did not run");
  const toolMessage = seen[1].find((m) => m.role === "tool");
  assert.match(String(toolMessage?.content), /"refused":true/u);
  assert.match(String(toolMessage?.content), /answer it now from a read/u);
  assert.equal(outcome.message.content, "Your browser is using the most, about two gigabytes.");
});

test("a background agent's turn is capped and told to finish a few steps before the cap", async () => {
  assert.ok(SUBAGENT_MAX_ITERATIONS < 100 && SUBAGENT_MAX_ITERATIONS >= 40, "below the 100-step default, above real app builds (38 steps)");
  let calls = 0;
  let toldAt = null;
  const inference = { chat: async (_p, _m, messages) => {
    calls += 1;
    if (messages.some((m) => m.role === "user" && m.content === SUBAGENT_WRAP_UP_NOTE)) { toldAt ??= calls; return { message: { role: "assistant", content: "Top memory: browser 2 GB. Not checked: swap history." } }; }
    return { message: { role: "assistant", content: null, tool_calls: [{ id: `c${calls}`, function: { name: "os", arguments: JSON.stringify({ cmd: "no such command" }) } }] } };
  } };
  const loop = new AgentToolLoop(fakeAppServer(), inference, fakeLog());
  loop._decide = () => ({ decision: "allow", source: "profile" });
  const outcome = await loop.startTurn(
    { threadId: "subagent-sa-test", config: { provider: "openai", model: "x", systemPrompt: "be helpful" }, history: [], homeDir: tmpHome() },
    "Check what is using the most memory and report.",
  );
  assert.equal(toldAt, SUBAGENT_MAX_ITERATIONS - SUBAGENT_WRAP_UP_STEPS);
  assert.equal(outcome.message.iterationLimitReached, undefined);
  assert.match(outcome.message.content, /Top memory/u);

  // Never answering, it stops at the cap, not at 100.
  let stubborn = 0;
  const loop2 = new AgentToolLoop(fakeAppServer(), { chat: async () => { stubborn += 1; return { message: { role: "assistant", content: null, tool_calls: [{ id: `s${stubborn}`, function: { name: "os", arguments: JSON.stringify({ cmd: "no such command" }) } }] } }; } }, fakeLog());
  loop2._decide = () => ({ decision: "allow", source: "profile" });
  const capped = await loop2.startTurn({ threadId: "subagent-sa-test2", config: { provider: "openai", model: "x", systemPrompt: "x" }, history: [], homeDir: tmpHome() }, "loop");
  assert.equal(stubborn, SUBAGENT_MAX_ITERATIONS);
  assert.equal(capped.message.iterationLimitReached, true);
});

test("an ordinary typed turn keeps its own limit and gets no wrap-up note", async () => {
  let calls = 0;
  const loop = new AgentToolLoop(fakeAppServer(), { chat: async (_p, _m, messages) => {
    calls += 1;
    assert.ok(!messages.some((m) => m.content === SUBAGENT_WRAP_UP_NOTE));
    return calls > SUBAGENT_MAX_ITERATIONS + 2 ? { message: { role: "assistant", content: "done" } } : { message: { role: "assistant", content: null, tool_calls: [{ id: `t${calls}`, function: { name: "os", arguments: JSON.stringify({ cmd: "no such command" }) } }] } };
  } }, fakeLog());
  loop._decide = () => ({ decision: "allow", source: "profile" });
  const outcome = await loop.startTurn({ threadId: "chat-1", config: { provider: "openai", model: "x", systemPrompt: "x" }, history: [], homeDir: tmpHome() }, "keep going");
  assert.equal(outcome.message.content, "done");
});

async function procFixture() {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "appmage-metrics-now-"));
  await fs.promises.mkdir(path.join(root, "pressure"));
  const uid = process.getuid();
  const proc = async (pid, name, rssPages, cmd) => {
    await fs.promises.mkdir(path.join(root, String(pid)));
    await fs.promises.writeFile(path.join(root, String(pid), "stat"), `${pid} (${name}) S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 100 20 ${rssPages}`);
    await fs.promises.writeFile(path.join(root, String(pid), "status"), `Name:\t${name}\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\n`);
    await fs.promises.writeFile(path.join(root, String(pid), "cmdline"), cmd);
  };
  await Promise.all([
    fs.promises.writeFile(path.join(root, "stat"), "cpu  10 0 5 100 0 0 0 0\n"),
    fs.promises.writeFile(path.join(root, "meminfo"), "MemTotal: 8000000 kB\nMemAvailable: 5000000 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n"),
    fs.promises.writeFile(path.join(root, "uptime"), "120.00 50.00\n"),
    fs.promises.writeFile(path.join(root, "loadavg"), "0.10 0.20 0.30 1/100 1\n"),
    ...["cpu", "memory", "io"].map((name) => fs.promises.writeFile(path.join(root, "pressure", name), "some avg10=0.00 avg60=0.00 avg300=0.00 total=0\n")),
    proc(4101, "chromium", 500000, "/usr/bin/chromium"),
    proc(4102, "gimp", 50000, "/usr/bin/gimp"),
  ]);
  return root;
}

test("a read with no one subscribed samples now, including what uses the most memory", async () => {
  const root = await procFixture();
  const service = new SystemMetricsService({ io: { emit: () => {} } }, { procRoot: root, sysRoot: root });
  assert.equal(service.timer, null, "no subscriber, no sampler");
  const snapshot = await service.sampleNow({ processes: true });
  assert.equal(snapshot.summary.memory.totalBytes, 8000000 * 1024);
  assert.equal(snapshot.processes.length, 2);
  const top = service.topConsumers(snapshot);
  assert.equal(top.byMemory[0].name, "chromium");
  assert.ok(top.byMemory[0].memoryMB > top.byMemory[1].memoryMB);
  assert.equal(service.timer, null, "a one-off read starts no stream");
  // A fresh snapshot is reused, not sampled again.
  const again = await service.sampleNow({ processes: true });
  assert.equal(again.timestamp, snapshot.timestamp);
  await service.destroy();
  await fs.promises.rm(root, { recursive: true, force: true });
});

// Live probe 2026-12-09: "what's eating my memory right now?" got no strong hint and read
// getSystemInfo, controls and the shell before handing over; "summarize the email from Dr.
// Zelmont" searched chats and files and said there was no such email. Each read is the best fit.
test("system load and an email from someone have a clear best-fit read", async () => {
  const { AgentCatalogue } = await import("../src/server/ai/catalogue/AgentCatalogue.js");
  const catalogue = await new AgentCatalogue().load();
  for (const [said, id] of [
    ["What's using the most memory?", "rpc:SystemRpc.getSystemPerformance"],
    ["Hey, what's eating my memory right now?", "rpc:SystemRpc.getSystemPerformance"],
    ["Summarize the email from Dr. Zelmont", "rpc:MailRpc.getMessages"],
  ]) {
    const [first] = catalogue.suggest(said, { limit: 3 });
    assert.equal(first?.id, id, said);
    assert.ok(first.best, `${said}: ${id} is the best fit`);
  }
});

// Live probe 2026-12-09: "Summarize the email from Dr. Zelmont" tried "mail search" (no such
// command), was offered contacts and web search, and answered from chats and memory. An invented
// area word names its owner: the mail read is offered first.
test("an unknown command offers the entries of the area it names first", async () => {
  const { createCommandRegistry } = await import("../src/server/ai/commands/index.js");
  const { AgentCatalogue } = await import("../src/server/ai/catalogue/AgentCatalogue.js");
  const registry = createCommandRegistry();
  registry.catalogue = await new AgentCatalogue().load();
  assert.equal(registry._unknown("mail search", ["*"]).didYouMean[0], "do rpc:MailRpc.searchMail"); // Mail can search by itself now
  assert.match(registry._unknown("email list", ["*"]).didYouMean.slice(0, 2).join(" "), /rpc:MailRpc\.getMessages/u);
});
