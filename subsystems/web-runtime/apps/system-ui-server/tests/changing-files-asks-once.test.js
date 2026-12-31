// The Assistant's write_file and edit_file: a file that is already there is changed only after a yes, in every profile, as
// FileManagerRpc.writeFile. One yes covers the folder until the task is done. Only the file that was asked about is written.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { BUILT_IN_PROFILES } from "../src/server/ai/permissions/PermissionProfiles.js";

const quiet = { info() {}, warn() {}, error() {}, debug() {}, event() {} };
const profileOf = (id) => BUILT_IN_PROFILES.find((profile) => profile.id === id);
const write = (file, content = "new") => ({ tool: "write_file", args: { path: file, content } });
const edit = (file, find, replace) => ({ tool: "edit_file", args: { path: file, find, replace } });

function home(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "changing-files-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const folder of ["Projects/app/.git/hooks", "Projects/app/src", "Projects/other/.git", "Documents/letters", ".config/tool"]) fs.mkdirSync(path.join(dir, folder), { recursive: true });
  for (const file of ["Projects/app/a.js", "Projects/app/src/b.js", "Projects/app/.git/hooks/pre-commit", "Projects/app/.envrc", "Projects/other/c.js", "Documents/one.txt", "Documents/two.txt",
    "Documents/letters/three.txt", "notes.txt", "more.txt", ".config/tool/settings"]) fs.writeFileSync(path.join(dir, file), "mine");
  return dir;
}

/** The Assistant makes these calls one after another; the person says yes to each card. */
function assistant(homeDir, { profile = "developer", mode = "assisted", reviewer = null, rules = [] } = {}) {
  let replies = [];
  const loop = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, { chat: async () => replies.shift() || { message: { role: "assistant", content: "done" } } }, quiet);
  loop._offeredTools = async () => ({ profile: { id: "test", grants: ["*"] }, tools: [], allows: () => true, allowsOperation: () => true });
  if (reviewer) loop._review = reviewer;
  const own = profileOf(profile);
  loop.policyByThread.set("t", { mode, profile: { ...own, rules: [...own.rules, ...rules] } });
  const at = (file) => (file.startsWith("/") ? file : path.join(homeDir, file));
  return { loop, async run(calls, { whileOpen = () => {}, thread = "t" } = {}) {
    replies = calls.map(({ tool, args }, i) => ({ message: { role: "assistant", content: null, tool_calls: [{ id: `c${i}`, function: { name: tool, arguments: JSON.stringify({ ...args, path: at(args.path) }) } }] } }));
    const cards = [];
    let step = await loop.startTurn({ threadId: thread, config: { provider: "x", model: "m", systemPrompt: "" }, history: [], homeDir, onToolActivity() {} }, "change the files of the app as we planned");
    while (step.type === "pendingApproval") {
      cards.push(step.approval);
      if (cards.length > 20) throw new Error("asked without end");
      await whileOpen(step.approval, cards.length);
      step = await loop.resumeApproval(step.approval.id, true, () => {}, {});
    }
    return { cards, activity: step.message.toolActivity || [] };
  } };
}
const read = (homeDir, file) => fs.readFileSync(path.join(homeDir, file), "utf8");

test("a file that is already there is asked about in every profile; Read-only refuses it", async (t) => {
  for (const profile of ["default", "developer"]) for (const call of [write("Projects/app/a.js"), edit("Projects/app/a.js", "mine", "new")]) {
    const dir = home(t), { cards } = await assistant(dir, { profile }).run([call]);
    assert.deepEqual([cards.length, cards[0].risk, read(dir, "Projects/app/a.js")], [1, "destructive", "new"], `${profile} ${call.tool}`);
  }
  const dir = home(t);
  assert.equal((await assistant(dir, { profile: "read-only" }).run([write("Projects/app/a.js")])).cards.length, 0);
  assert.equal((await assistant(dir, { mode: "locked" }).run([write("Projects/app/a.js")])).cards.length, 0);
  assert.equal(read(dir, "Projects/app/a.js"), "mine");
});

test("one yes covers the project until the task is done, and the card says so", async (t) => {
  const dir = home(t), a = assistant(dir);
  const work = [edit("Projects/app/a.js", "mine", "one"), write("Projects/app/src/b.js"), edit("Projects/app/a.js", "one", "two"), write("Projects/app/src/new.js")];
  const { cards } = await a.run(work);
  assert.equal(cards.length, 1);
  assert.match(cards[0].description, new RegExp(`Yes also covers making and changing other files in ${dir}/Projects/app and its subfolders until this task is done`, "u"));
  assert.deepEqual([read(dir, "Projects/app/a.js"), read(dir, "Projects/app/src/b.js")], ["two", "new"]);
  assert.equal((await a.run([write("Projects/app/a.js", "three")])).cards.length, 1, "the next task asks again");
  // In Default a new file asks too; the same yes covers it.
  assert.equal((await assistant(home(t), { profile: "default" }).run(work)).cards.length, 1);
});

test("the yes stays in its folder; what is hidden or in the home folder itself is asked about one by one", async (t) => {
  const count = async (...files) => (await assistant(home(t)).run(files.map((file) => write(file)))).cards.length;
  assert.equal(await count("Projects/app/a.js", "Projects/other/c.js"), 2, "another project");
  assert.equal(await count("Documents/one.txt", "Documents/two.txt"), 1, "a plain folder");
  assert.equal(await count("Documents/one.txt", "Documents/letters/three.txt"), 2, "but not the folders in it");
  assert.equal(await count("notes.txt", "more.txt"), 2, "files in the home folder");
  assert.equal(await count("Projects/app/a.js", "Projects/app/.git/hooks/pre-commit"), 2, "a project's hooks");
  assert.equal(await count("Projects/app/a.js", "Projects/app/.envrc"), 2, "hidden settings");
  assert.equal((await assistant(home(t)).run([write(".config/tool/settings")])).cards[0].description.includes("Yes also"), false);
});

test("what the Assistant itself made in this task is changed without another question, until somebody else changes it", async (t) => {
  const dir = home(t);
  assert.equal((await assistant(dir).run([write("Projects/app/x.js", "one"), edit("Projects/app/x.js", "one", "two")])).cards.length, 0);
  assert.equal(read(dir, "Projects/app/x.js"), "two");
  const other = assistant(dir), execute = other.loop.toolRegistry.execute.bind(other.loop.toolRegistry);
  other.loop.toolRegistry.execute = async (...call) => { const out = await execute(...call); fs.appendFileSync(path.join(dir, "Projects/app/y.js"), " and mine"); return out; };
  assert.equal((await other.run([write("Projects/app/y.js", "one"), write("Projects/app/y.js", "two")])).cards.length, 1);
});

test("a rule the person made is their yes; the profile's own is not", async (t) => {
  const dir = home(t);
  assert.equal((await assistant(dir, { rules: [{ kind: "fileWrite", pattern: `${dir}/Projects/app/**`, action: "allow" }] }).run([write("Projects/app/a.js")])).cards.length, 0);
});

test("Auto mode: the reviewer's yes covers the folder where the profile allows edits, else each file is reviewed", async (t) => {
  const reviewed = async (profile, ...files) => { let count = 0; const { cards } = await assistant(home(t), { profile, mode: "auto", reviewer: async () => { count += 1; return { decision: "allow", source: "reviewer" }; } }).run(files.map((file) => write(file))); return [count, cards.length]; };
  assert.deepEqual(await reviewed("developer", "Projects/app/a.js", "Projects/app/src/b.js"), [1, 0]);
  assert.deepEqual(await reviewed("default", "Projects/app/a.js", "Projects/app/src/b.js"), [2, 0]);
});

test("a helper is covered by the yes of the conversation that started it, not the other way round", () => {
  const { planApprovals } = assistant("/home/u").loop;
  planApprovals.link("child", "t");
  planApprovals.grantFolder("t", { folder: "/home/u/p", deep: false });
  planApprovals.grantFolder("child", { folder: "/home/u/q", deep: false });
  const covers = (thread, folder) => planApprovals.coversFolder(thread, `/home/u/${folder}/x`, { folder: `/home/u/${folder}`, deep: false });
  assert.deepEqual([covers("child", "p"), covers("t", "p"), covers("t", "q")], [true, true, false]);
});

test("a file that changed, appeared or was swapped while the card was open is asked about again", async (t) => {
  const changes = {
    "changed": ["Projects/app/a.js", (file) => fs.writeFileSync(file, "theirs")],
    "another file in its place": ["Projects/app/a.js", (file) => { fs.writeFileSync(`${file}.n`, "mine"); fs.renameSync(`${file}.n`, file); }],
    "appeared": ["Documents/new.txt", (file) => fs.writeFileSync(file, "theirs")],
  };
  for (const [name, [file, change]] of Object.entries(changes)) {
    const dir = home(t);
    const { cards } = await assistant(dir, { profile: "default" }).run([write(file)], { whileOpen: (_card, nth) => { if (nth === 1) change(path.join(dir, file)); } });
    assert.deepEqual([cards.length, cards[1]?.filesChanged, cards[1]?.risk, read(dir, file)], [2, true, "destructive", "new"], name);
  }
});

test("between the last look and the write nothing else is replaced", async (t) => {
  for (const [file, call] of [["Projects/app/a.js", write("Projects/app/a.js")], ["Projects/app/a.js", edit("Projects/app/a.js", "mine", "new")], ["Projects/app/new.js", write("Projects/app/new.js")]]) {
    const dir = home(t), a = assistant(dir), execute = a.loop.toolRegistry.execute.bind(a.loop.toolRegistry);
    a.loop.toolRegistry.execute = async (...given) => { fs.writeFileSync(path.join(dir, file), "theirs, mine"); return execute(...given); };
    const { activity } = await a.run([call]);
    assert.equal(read(dir, file), "theirs, mine", `${call.tool} ${file}`);
    assert.match(JSON.stringify(activity), /changed since it was looked at/u);
  }
});

test("a system call's file that appears between the two looks is asked about", async (t) => {
  const dir = home(t), { loop } = assistant(dir), file = path.join(dir, "Documents/late.txt");
  loop.toolRegistry.declarationOf = async () => ({ loses: { replaces: "filePath" }, paths: { filePath: "write" } });
  loop._riskClass = async () => { fs.writeFileSync(file, "theirs"); return { risk: "local-write", everyday: true }; }; // it was looked for before that
  const risk = await loop._operationRisk("os_rpc_call", { method: "FileManagerRpc.writeFile", params: { filePath: file, content: "new" } }, { threadId: "t", homeDir: dir });
  assert.deepEqual([risk.risk, risk.everyday], ["destructive", false]);
});

test("a system call that replaces a file doesn't run on another one than was asked about", async (t) => {
  const dir = home(t), a = assistant(dir), ran = [], file = path.join(dir, "Documents/one.txt");
  a.loop.toolRegistry.declarationOf = async () => ({ loses: { replaces: "filePath" }, paths: { filePath: "write" } });
  a.loop.toolRegistry.execute = async (tool) => { ran.push(tool); return { ok: true }; };
  const args = a.loop.toolRegistry.settle("os_rpc_call", { method: "FileManagerRpc.writeFile", params: { filePath: file, content: "new" } });
  await a.loop._operationRisk("os_rpc_call", args, { threadId: "t", homeDir: dir });
  const run = () => a.loop._executeInterruptible("t", "os_rpc_call", args, { threadId: "t", homeDir: dir });
  assert.equal((await run()).ok, true);
  fs.writeFileSync(file, "theirs");
  assert.deepEqual([(await run()).code, ran.length], ["FILE_CHANGED", 1]);
});
