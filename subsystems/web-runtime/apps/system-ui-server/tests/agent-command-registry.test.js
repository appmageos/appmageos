// The command set behind the Assistant's `os` tool. One fixed tool; commands are
// discovered through help and search results, validated against their schema, limited by the
// agent's grants, and translated into the operations the tool loop already approves and runs.
import test from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { CommandRegistry, definePack, grantMatches, tokenize } from "../src/server/ai/commands/CommandRegistry.js";
import { createCommandRegistry, PACKS } from "../src/server/ai/commands/index.js";

const reg = () => createCommandRegistry();

test("CLI-style text and structured args resolve to the same operation", async () => {
  const r = reg();
  const fromText = await r.resolve({ cmd: "calendar search \"team lunch\" --limit 3" });
  const fromArgs = await r.resolve({ cmd: "calendar search", args: { query: "team lunch", limit: 3 } });
  assert.deepEqual(fromText.ops?.[0], { tool: "os_rpc_call", args: { method: "CalendarRpc.searchEvents", params: { query: "team lunch", limit: 3 } } });
  assert.deepEqual(fromArgs.ops, fromText.ops);
  assert.equal(fromText.command, "calendar search");
});

test("the last positional takes the rest of the words", async () => {
  const out = await reg().resolve({ cmd: "web search weather in Chennai today" });
  assert.deepEqual(out.ops?.[0], { tool: "web_search", args: { query: "weather in Chennai today" } });
});

test("invalid args return the problems and the command's help, nothing runs", async () => {
  const out = await reg().resolve({ cmd: "agent spawn" });
  assert.equal(out.ops, undefined);
  assert.equal(out.result.code, "INVALID_ARGS");
  assert.deepEqual(out.result.problems, ["task: Required"]);
  assert.match(out.result.help, /^agent spawn <task>/u);
  const enumErr = await reg().resolve({ cmd: "calendar respond e1 maybe" });
  assert.match(enumErr.result.problems[0], /^response:/u);
});

test("help, namespace help, a group and --help are discovery results, not operations", async () => {
  const r = reg();
  assert.match((await r.resolve({ cmd: "help" })).result.text, /calendar\s+Calendar events/u);
  assert.match((await r.resolve({ cmd: "calendar --help" })).result.text, /^calendar: /u);
  assert.match((await r.resolve({ cmd: "calendar" })).result.text, /today\s+Today's events/u);
  assert.match((await r.resolve({ cmd: "agent subagents" })).result.text, /agent subagents stop/u);
  assert.match((await r.resolve({ cmd: "calendar create --help" })).result.text, /Args:\n  title: text \(positional\)/u);
  assert.match((await r.resolve({ cmd: "search screen recording" })).result.text, /^record start/mu);
});

test("grants hide and refuse commands outside them", async () => {
  const r = reg();
  const grants = ["calendar *", "agent spawn", "agent subagents list"];
  assert.ok(grantMatches("calendar *", "calendar today"));
  assert.ok(!grantMatches("calendar *", "calendars x"));
  assert.ok(!grantMatches("agent subagents list", "agent subagents stop"));
  const refused = await r.resolve({ cmd: "admin run", args: { reason: "x", argv: ["id"] } }, { grants });
  assert.equal(refused.result.code, "NOT_GRANTED");
  assert.ok((await r.resolve({ cmd: "agent spawn tidy downloads" }, { grants })).ops);
  const help = (await r.resolve({ cmd: "help" }, { grants })).result.text;
  assert.match(help, /agent .*\(2\)/u);
  assert.doesNotMatch(help, /admin/u);
});

test("unknown commands suggest close ones", async () => {
  const out = await reg().resolve({ cmd: "calendar agenda" });
  assert.equal(out.result.code, "UNKNOWN_COMMAND");
});

test("a translation may read before it decides (record stop)", async () => {
  const r = reg();
  const idle = await r.resolve({ cmd: "record stop" }, { readRpc: async () => ({ state: "idle" }) });
  assert.equal(idle.result.ok, false);
  const busy = await r.resolve({ cmd: "record stop" }, { readRpc: async () => ({ state: "recording", recordingId: "r1" }) });
  assert.deepEqual(busy.ops?.[0], { tool: "os_rpc_call", args: { method: "SystemRpc.stopScreencast", params: { recordingId: "r1" } } });
});

test("view keeps lists small; a large result becomes a reference read in parts", () => {
  const r = reg();
  const list = { events: Array.from({ length: 80 }, (_, i) => ({ id: `e${i}`, title: i % 2 ? "Standup" : "Lunch", notes: "x" })) };
  const shaped = r.shape(list, { limit: 5, fields: ["id", "title"], search: "lunch" }, { threadId: "t" });
  assert.equal(shaped.events.length, 5);
  assert.deepEqual(Object.keys(shaped.events[0]), ["id", "title"]);
  assert.equal(shaped.total, 40);
  const big = { text: "y".repeat(40_000) };
  const ref = r.shape(big, {}, { threadId: "t" });
  assert.equal(ref.truncated, true);
  assert.equal(r.readRef(ref.ref, {}, { threadId: "other" }).code, "NOT_FOUND", "another conversation cannot read it");
  const reread = r.readRef(ref.ref, {}, { threadId: "t" });
  assert.equal(reread.truncated, true);
  assert.equal(reread.ref, ref.ref, "reading a ref never stores it again (2026-12-04: the agent looped on new refs)");
});

// 2026-12-04: "what's playing" took 9 model calls -- the media state became a ref with a raw
// JSON preview of its library; the answer (nowPlaying) was never visible.
test("a large result's outline keeps the small fields; a path reads one part", () => {
  const r = reg();
  const media = { nowPlaying: { title: "Kanmani Anbodu", artist: "Ilaiyaraaja", state: "playing" }, volume: 40,
    home: { library: Array.from({ length: 400 }, (_, i) => ({ id: `t${i}`, title: `Track ${i}`, album: "x".repeat(60) })) } };
  const out = r.shape(media, {}, { threadId: "t" });
  assert.equal(out.truncated, true);
  assert.deepEqual(out.outline.nowPlaying, media.nowPlaying);
  assert.equal(out.outline.volume, 40);
  assert.equal(out.outline.home.library.count, 400);
  assert.equal(out.outline.home.library.first.length, 3);
  assert.ok(JSON.stringify(out).length < 6000);
  assert.deepEqual(r.readRef(out.ref, { path: "home.library.7" }, { threadId: "t" }), media.home.library[7]);
  assert.equal(r.readRef(out.ref, { path: "nope" }, { threadId: "t" }).code, "NOT_FOUND");
  assert.deepEqual(r.shape({ a: 1, b: 2, c: 3 }, { fields: ["a", "c"] }, {}), { a: 1, c: 3 });
});

test("every command has a one-line description and a translation or handler", () => {
  for (const pack of PACKS) {
    for (const [name, def] of Object.entries(pack.commands)) {
      assert.ok(def.description && !def.description.includes("\n") && def.description.length <= 100, `${pack.namespace} ${name}: one short line`);
      assert.ok(def.to || def.run, `${pack.namespace} ${name}`);
    }
  }
});

test("a pack must be defined, and quoting survives tokenizing", () => {
  assert.throws(() => new CommandRegistry().register({ namespace: "x", commands: {} }), /definePack/u);
  assert.deepEqual(tokenize(`a "b c" 'd e' f`), ["a", "b c", "d e", "f"]);
  const r = new CommandRegistry().register(definePack({ namespace: "n", commands: { go: { description: "Go", args: z.object({ n: z.number(), on: z.boolean().default(false) }), to: (a) => ({ tool: "t", args: a }) } } }));
  return r.resolve({ cmd: "n go --n 4 --on" }).then((out) => assert.deepEqual(out.ops?.[0].args, { n: 4, on: true }));
});

test("regression: find takes its words under the names models use, and says what it needs when given none", async () => {
  // 2026-12-06 g.launcher.texteditor.pin: find with args {words} answered `Nothing matches ""` eleven times.
  const r = reg();
  const seen = [];
  r.findText = async (q) => { seen.push(q); return "ok"; };
  r.catalogue = { load: async () => {} };
  await r.resolve({ cmd: "find", args: { words: "pin text editor" } });
  await r.resolve({ cmd: "find", args: { text: "launcher pins" } });
  assert.deepEqual(seen, ["pin text editor", "launcher pins"]);
  assert.equal((await r.resolve({ cmd: "find", args: {} })).result.code, "INVALID_ARGS");
});

// s07 (2026-12-11): "files read" of ten invoices whose names have spaces came as one string; the last positional took
// all of it as one path, the read failed, and the voice turn read them one by one until its steps ran out.
test("files read splits several paths written in one string, and keeps one path with spaces whole", async () => {
  const many = await reg().resolve({ cmd: "files read /home/k/Documents/Invoices/2026-11-02 Tealbrook Fibre.pdf /home/k/Documents/Invoices/2026-11-03 Marigold Desk.pdf ~/Documents/Invoices/2026-11-05 Cobalt Ridge.pdf" });
  assert.deepEqual(many.ops.map((op) => op.args.path), ["/home/k/Documents/Invoices/2026-11-02 Tealbrook Fibre.pdf", "/home/k/Documents/Invoices/2026-11-03 Marigold Desk.pdf", "~/Documents/Invoices/2026-11-05 Cobalt Ridge.pdf"]);
  const inArgs = await reg().resolve({ cmd: "files read", args: { paths: "/home/k/a b.pdf /home/k/c d.pdf" } });
  assert.deepEqual(inArgs.ops.map((op) => op.args.path), ["/home/k/a b.pdf", "/home/k/c d.pdf"]);
  const one = await reg().resolve({ cmd: "files read ~/Notes / ideas.txt" });
  assert.deepEqual(one.ops.map((op) => op.args.path), ["~/Notes / ideas.txt"], "a name with \" / \" in it stays one path");
});

// 2026-12-11 default VM (Studio launch video): "shell read output" (the tool shell_read_output by
// another name) came back UNKNOWN_COMMAND with only "Use help"; the turn searched again.
test("an unknown command named after a tool offers that tool's command and its group's commands", async () => {
  const out = await reg().resolve({ cmd: "shell read output", args: { jobId: "j3" } });
  assert.equal(out.result.code, "UNKNOWN_COMMAND");
  assert.equal(out.result.didYouMean[0], "shell status");
  assert.ok(out.result.shellCommands.some((line) => line.startsWith("shell status -- ")));
});

// The prompt once said "agent permissions check, then request" before any multi-step task, and
// the check was called with nothing to check three times in one turn (INVALID_ARGS each time).
test("agent permissions check with nothing to check answers with the permissions", async () => {
  const out = await reg().resolve({ cmd: "agent permissions check" });
  assert.deepEqual(out.ops, [{ tool: "permissions_status", args: {} }]);
  const planned = await reg().resolve({ cmd: "agent permissions check", args: { tool: "os", args: { cmd: "calendar delete e1" } } });
  assert.equal(planned.ops[0].tool, "check_permission");
});
