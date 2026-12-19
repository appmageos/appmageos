// Open what you made (showcase review, 2026-12-09, b2): "Write a one-page summary of the launch notes
// as a Word document" wrote the file and replied; the person never saw it. On a test VM (2026-12-10) the
// same request ran pandoc in a shell. Whatever made it, the turn ends with the new file open.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { madeFiles, asksToMake, pathsOf } from "../src/server/ai/tools/OpenWhatYouMade.js";

const quiet = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
const answer = (text) => ({ message: { role: "assistant", content: text } });
const call = (id, name, args) => ({ message: { role: "assistant", content: null, tool_calls: [{ id, function: { name, arguments: JSON.stringify(args) } }] } });

function harness(script, onRun) {
  const opened = [];
  const inference = { chat: async () => script.shift() || answer("(none)") };
  const registry = { openFile: async (file) => { opened.push(file); return { ok: true }; } };
  const loop = new AgentToolLoop({ getService: async (name) => (name === "DesktopAppRegistryService" ? registry : null), io: { emit: () => {} } }, inference, quiet);
  loop._platformBootstrap = async () => "";
  loop._decide = () => ({ decision: "allow", source: "test" });
  loop.toolRegistry = {
    settle: (_tool, args) => args,
    getToolDefinitions: () => [], describeAction: (n) => n, formatInput: () => "", formatOutput: () => "", auditArgs: () => ({}),
    checkExclusion: () => ({ excluded: false }), execute: async (name, args) => onRun(name, args),
  };
  return { loop, opened };
}

test("regression: a Word document the person asked for, made by a shell command, ends open", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "made-"));
  const notes = path.join(home, "launch-notes.md");
  fs.writeFileSync(notes, "# notes");
  fs.utimesSync(notes, new Date(Date.now() - 3_600_000), new Date(Date.now() - 3_600_000));
  const doc = path.join(home, "launch-summary.docx");
  const { loop, opened } = harness([call("c1", "run_shell_command", { command: `pandoc ${notes} -o ${doc}` }), answer("I've written a one-page summary as a Word document in your home folder.")],
    () => { fs.writeFileSync(doc, "docx bytes"); return { ok: true, exitCode: 0 }; });
  const out = await loop.startTurn({ threadId: "t-made", config: { provider: "p", model: "m", systemPrompt: "" }, history: [], homeDir: home }, "Write a one-page summary of my launch notes as a Word document.");
  assert.deepEqual(opened, [doc], "the new document is opened; the older notes it read are not");
  assert.ok(out.message.toolActivity.some((a) => a.toolName === "open_made_file" && a.outcome === "executed"), "shown in the turn's trace");
});

test("a request that only changes or reads something opens nothing", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "made-"));
  const file = path.join(home, "todo.txt");
  const { loop, opened } = harness([call("c1", "write_file", { path: file, content: "x" }), answer("Updated.")], () => { fs.writeFileSync(file, "x"); return { ok: true, verified: true }; });
  await loop.startTurn({ threadId: "t-made2", config: { provider: "p", model: "m", systemPrompt: "" }, history: [], homeDir: home }, "Add milk to my todo list.");
  assert.deepEqual(opened, []);
});

test("made files: new ones only, not opened ones, not hidden places, not a many-file build", async () => {
  const home = "/home/p";
  const since = 1_000_000;
  const files = { "/home/p/Documents/a.docx": since + 5, "/home/p/old.md": since - 60_000, "/home/p/.local/share/appmage/projects/x/index.html": since + 5 };
  const statFile = async (f) => (f in files ? { isFile: () => true, mtimeMs: files[f] } : Promise.reject(new Error("ENOENT")));
  const rec = (params, extra = {}) => ({ tool: "run_shell_command", family: "run_shell_command", change: true, ok: true, call: { method: "run_shell_command", params }, ...extra });
  assert.deepEqual(await madeFiles({ said: "make a doc", record: [rec({ command: "pandoc ~/old.md -o ~/Documents/a.docx" })], since, home, statFile }), ["/home/p/Documents/a.docx"]);
  assert.deepEqual(await madeFiles({ said: "make a doc", record: [rec({ command: "x -o /home/p/Documents/a.docx" }), { tool: "do rpc:DesktopAppRegistryRpc.openFile", family: "rpc:DesktopAppRegistryRpc", change: true, ok: true, call: { method: "rpc:DesktopAppRegistryRpc.openFile", params: { filePath: "/home/p/Documents/a.docx" } } }], since, home, statFile }), [], "already opened");
  assert.deepEqual(await madeFiles({ said: "make an app", record: [rec({ path: "/home/p/.local/share/appmage/projects/x/index.html" })], since, home, statFile }), []);
  assert.equal(asksToMake("write a summary but don't open it"), false);
  assert.equal(asksToMake("can you make a doc?"), false);
  const seen = { tool: "do rpc:StudioRpc.render", change: true, ok: true, call: { method: "rpc:StudioRpc.render", params: {} } };
  Object.defineProperty(seen, "seen", { value: JSON.stringify({ output: "/home/p/Videos/trip.mp4" }) });
  assert.deepEqual(pathsOf(seen, home), ["/home/p/Videos/trip.mp4"], "a path the change answered (a render's output) counts");
});

// b4 (2026-12-10): "Make a widget that counts down to my holiday" -- the widget's creation/index.html was opened in the
// Browser at the end of the turn ("Can't reach this page", with the Browser's restored Wikipedia tab). A creation's
// source is shown by its check and deploy, never opened as a file.
test("a creation's source files are never opened", async () => {
  const since = 1_000_000;
  const widget = "/var/lib/appmage/users/1000/data/appmage/projects/widget-holiday-countdown/creation/index.html";
  const entry = "/var/lib/appmage/users/1000/data/appmage/experience/projects/default/src/entrypoints/ecg.js";
  const statFile = async () => ({ isFile: () => true, mtimeMs: since + 5 });
  const rec = (p) => ({ tool: "write_file", family: "write_file", change: true, ok: true, call: { method: "write_file", params: { path: p } } });
  assert.deepEqual(await madeFiles({ said: "Make a widget that counts down to my holiday.", record: [rec(widget), rec(entry)], since, home: "/home/p", statFile }), []);
});
