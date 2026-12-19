import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { execFileSync } from "node:child_process";
import { AgentToolRegistry, TOOL_DEFINITIONS, TOOL_PERMISSION_CATEGORY, NO_APPROVAL_TOOLS } from "../src/server/ai/tools/AgentToolRegistry.js";
import { SqliteThreadStore } from "../src/server/ai/memory/SqliteThreadStore.js";

function tmpHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "appmage-tooltest-"));
}

function scopeFor(homeDir) {
  return { homeDir, extraRoots: new Set(), threadId: "test-thread" };
}

function fakeLog() {
  return { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
}

test("edit_file replaces a unique match and reports replaced: true", async () => {
  const home = tmpHome();
  const filePath = path.join(home, "file.txt");
  fs.writeFileSync(filePath, "hello world\ngoodbye world\n");
  const registry = new AgentToolRegistry({}, fakeLog());
  const result = await registry.execute("edit_file", { path: "file.txt", find: "hello world", replace: "hi world" }, scopeFor(home));
  assert.equal(result.replaced, true);
  assert.equal(fs.readFileSync(filePath, "utf8"), "hi world\ngoodbye world\n");
});

test("edit_file refuses (does not guess) when find matches zero times", async () => {
  const home = tmpHome();
  fs.writeFileSync(path.join(home, "file.txt"), "hello world\n");
  const registry = new AgentToolRegistry({}, fakeLog());
  const result = await registry.execute("edit_file", { path: "file.txt", find: "not present", replace: "x" }, scopeFor(home));
  assert.ok(result.error);
  assert.equal(fs.readFileSync(path.join(home, "file.txt"), "utf8"), "hello world\n"); // unchanged
});

test("edit_file refuses (does not guess) when find matches more than once", async () => {
  const home = tmpHome();
  fs.writeFileSync(path.join(home, "file.txt"), "dup\ndup\n");
  const registry = new AgentToolRegistry({}, fakeLog());
  const result = await registry.execute("edit_file", { path: "file.txt", find: "dup", replace: "x" }, scopeFor(home));
  assert.ok(result.error);
  assert.match(result.error, /matches 2 places/);
});

test("edit_file stays within file scope (rejects an out-of-scope path)", async () => {
  const home = tmpHome();
  const registry = new AgentToolRegistry({}, fakeLog());
  const result = await registry.execute("edit_file", { path: "/etc/passwd", find: "root", replace: "x" }, scopeFor(home));
  assert.ok(result.error);
  assert.match(result.error, /outside the allowed file scope/);
});

test("search_files returns a clear error (not a crash) when ripgrep is unavailable", async () => {
  const home = tmpHome();
  fs.writeFileSync(path.join(home, "file.txt"), "needle in a haystack\n");
  const registry = new AgentToolRegistry({}, fakeLog());
  const result = await registry.execute("search_files", { query: "needle", path: "." }, scopeFor(home));
  // Either a real match (if rg happens to be installed in this environment) or the
  // explicit "not installed" error -- never an unhandled crash either way.
  assert.ok(result.matches || result.error);
  if (result.error) assert.match(result.error, /ripgrep/i);
});

test("avatar_control validates required args per action before touching appServer", async () => {
  const registry = new AgentToolRegistry({ io: { emit: () => { throw new Error("should not be called"); } } }, fakeLog());
  const missingText = await registry.execute("avatar_control", { action: "speak" }, scopeFor(tmpHome()));
  assert.ok(missingText.error);
  const missingGesture = await registry.execute("avatar_control", { action: "gesture" }, scopeFor(tmpHome()));
  assert.ok(missingGesture.error);
  const unknownAction = await registry.execute("avatar_control", { action: "moonwalk" }, scopeFor(tmpHome()));
  assert.ok(unknownAction.error);
});

test("avatar_control broadcasts the expected payload via appServer.io.emit when enabled", async () => {
  let emitted = null;
  const fakeAppServer = {
    getService: async (name) => {
      if (name === "OSConfigurationService") {
        return { getSettings: async () => ({ avatar: { enabled: true } }) };
      }
      return null;
    },
    io: { emit: (event, payload) => { emitted = { event, payload }; } }
  };
  const registry = new AgentToolRegistry(fakeAppServer, fakeLog());
  const result = await registry.execute("avatar_control", { action: "speak", text: "hello" }, scopeFor(tmpHome()));
  assert.equal(result.ok, true);
  assert.equal(emitted.event, "agent:avatar-control");
  assert.equal(emitted.payload.action, "speak");
  assert.equal(emitted.payload.text, "hello");

  const emoResult = await registry.execute("avatar_control", { action: "emotion", emotion: "happy" }, scopeFor(tmpHome()));
  assert.equal(emoResult.ok, true);
  assert.equal(emitted.payload.action, "emotion");
  assert.equal(emitted.payload.emotion, "happy");

  // Directed moves (tours, videos): fractions of the desktop, validated before anything is broadcast.
  const move = await registry.execute("avatar_control", { action: "moveTo", x: 0.25, y: 0.6, durationMs: 1800 }, scopeFor(tmpHome()));
  assert.equal(move.ok, true);
  assert.deepEqual([emitted.payload.action, emitted.payload.x, emitted.payload.y, emitted.payload.durationMs], ["moveTo", 0.25, 0.6, 1800]);
  emitted = null;
  const bad = await registry.execute("avatar_control", { action: "moveTo", x: 400, y: 0.5 }, scopeFor(tmpHome()));
  assert.match(bad.error, /fractions of the desktop/);
  assert.equal(emitted, null);
});

test("avatar_control(speak) is declined during a realtime voice turn -- the voice engine already speaks the reply itself", async () => {
  // Confirmed live 2026-08-29 (see AgentToolRegistry.js's own comment on this check):
  // the model called avatar_control(speak) anyway despite the system prompt telling it
  // not to, producing two independent audio outputs playing over each other and a
  // self-sustaining interrupt cascade. This is the code-level enforcement, not a prompt.
  let emitted = false;
  const fakeAppServer = {
    getService: async (name) => (name === "OSConfigurationService" ? { getSettings: async () => ({ avatar: { enabled: true } }) } : null),
    io: { emit: () => { emitted = true; } },
  };
  const registry = new AgentToolRegistry(fakeAppServer, fakeLog());
  const result = await registry.execute("avatar_control", { action: "speak", text: "hi" }, { ...scopeFor(tmpHome()), voiceMode: true });
  assert.equal(result.ok, false);
  assert.match(result.error, /Declined/);
  assert.equal(emitted, false); // never even reached the broadcast

  // Outside voice mode, the exact same call goes through normally.
  const normalResult = await registry.execute("avatar_control", { action: "speak", text: "hi" }, { ...scopeFor(tmpHome()), voiceMode: false });
  assert.equal(normalResult.ok, true);
});

test("avatar_control declines to process action when mascot is turned off in settings, keeping tool defined", async () => {
  let emitted = null;
  const fakeAppServer = {
    getService: async (name) => {
      if (name === "OSConfigurationService") {
        return { getSettings: async () => ({ avatar: { enabled: false } }) };
      }
      return null;
    },
    io: { emit: (event, payload) => { emitted = { event, payload }; } }
  };
  const registry = new AgentToolRegistry(fakeAppServer, fakeLog());

  // 1. Tool remains present in TOOL_DEFINITIONS to prevent prompt cache loss
  assert.ok(TOOL_DEFINITIONS.some(t => t.function.name === "avatar_control"));

  // 2. Execution is declined when avatar.enabled is false
  const result = await registry.execute("avatar_control", { action: "gesture", gesture: "wave" }, scopeFor(tmpHome()));
  assert.equal(result.ok, false);
  assert.match(result.error, /disabled|turned off/i);
  assert.equal(emitted, null); // Nothing emitted to desktop
});

test("avatar_control never requires approval and is not in TOOL_PERMISSION_CATEGORY's approval-gated set", () => {
  assert.equal(NO_APPROVAL_TOOLS.has("avatar_control"), true);
  assert.equal(TOOL_PERMISSION_CATEGORY.avatar_control, "avatarControl");
});

test("run_shell_command persists cwd across two calls in the same scope (persistent session)", async () => {
  const home = tmpHome();
  fs.mkdirSync(path.join(home, "subdir"));
  const registry = new AgentToolRegistry({}, fakeLog());
  registry.sandbox = false; // the shell sandbox is covered by agent-sandbox.test.js
  const scope = scopeFor(home);
  try {
    await registry.execute("run_shell_command", { command: "cd subdir" }, scope);
    const result = await registry.execute("run_shell_command", { command: "pwd" }, scope);
    assert.match(result.stdout.trim(), /subdir$/);
  } finally {
    // Otherwise the persistent bash child this spins up keeps the test process's
    // event loop alive indefinitely -- it's meant to outlive one tool call by
    // design (that's the whole point), but a test must still clean it up itself.
    registry.shellSessions.destroyAll();
  }
});

test("search_conversation_history finds a match in the archived (pre-compaction) history", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "appmage-histtest-"));
  const configDir = path.join(home, ".config", "appmage");
  const seedStore = new SqliteThreadStore(configDir);
  await seedStore.append("t1", [{ role: "user", content: "my favorite color is teal" }]);
  await seedStore.close();
  const registry = new AgentToolRegistry({}, fakeLog());
  const scope = { homeDir: home, extraRoots: new Set(), threadId: "t1" };
  const result = await registry.execute("search_conversation_history", { query: "favorite color" }, scope);
  assert.equal(result.count, 1);
  assert.match(result.matches[0].content, /teal/);
});

test("search_conversation_history returns an empty, non-error result when no archive exists yet", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "appmage-histtest-"));
  const registry = new AgentToolRegistry({}, fakeLog());
  const scope = { homeDir: home, extraRoots: new Set(), threadId: "brand-new-thread" };
  const result = await registry.execute("search_conversation_history", { query: "anything" }, scope);
  assert.equal(result.count, 0);
  assert.ok(result.note);
});

test("search_conversation_history never requires approval", () => {
  assert.equal(NO_APPROVAL_TOOLS.has("search_conversation_history"), true);
});

// "find files with 'invoice' in the name" had no command (search_files reads contents),
// so the agent fell back to --help and shell find. names mode lists matching file names.
const hasRipgrep = (() => { try { execFileSync("rg", ["--version"], { stdio: "ignore" }); return true; } catch { return false; } })();
test("search_files names mode finds files by name, case-insensitively, inside the scope", { skip: !hasRipgrep && "ripgrep not installed here" }, async () => {
  const home = tmpHome();
  fs.mkdirSync(path.join(home, "docs"));
  fs.writeFileSync(path.join(home, "docs", "Invoice-March.pdf"), "x");
  fs.writeFileSync(path.join(home, "docs", "notes.txt"), "invoice inside, not in the name");
  const registry = new AgentToolRegistry({}, fakeLog());
  const byName = await registry.execute("search_files", { query: "invoice", names: true, path: "." }, scopeFor(home));
  assert.deepEqual(byName.files.map((f) => path.basename(f)), ["Invoice-March.pdf"]);
  const glob = await registry.execute("search_files", { query: "*.txt", names: true, path: "." }, scopeFor(home));
  assert.deepEqual(glob.files.map((f) => path.basename(f)), ["notes.txt"]);
  // Corpus: "the Agentic AI in AppMageOS short video" is Agentic-AI-in-AppMageOS-short.mp4.
  fs.writeFileSync(path.join(home, "docs", "Agentic-AI-in-AppMageOS-short.mp4"), "x");
  const spoken = await registry.execute("search_files", { query: "agentic AI in appmageos short", names: true, path: "." }, scopeFor(home));
  assert.deepEqual(spoken.files.map((f) => path.basename(f)), ["Agentic-AI-in-AppMageOS-short.mp4"]);
  const outside = await registry.execute("search_files", { query: "x", names: true, path: "/etc" }, scopeFor(home));
  assert.match(outside.error, /outside the allowed file scope/u);
});

// Corpus run 6: a search for a title found only a project file mentioning it, and the
// agent played the wrong video. A text search now also lists the files named that way, first.
test("search_files text search also lists files named like the query", { skip: !hasRipgrep && "ripgrep not installed here" }, async () => {
  const home = tmpHome();
  fs.mkdirSync(path.join(home, "Videos"));
  fs.writeFileSync(path.join(home, "Videos", "Agentic-AI-in-AppMageOS-short.mp4"), "binary");
  fs.writeFileSync(path.join(home, "timeline.json"), '{ "title": "Agentic AI in AppMageOS short" }');
  const registry = new AgentToolRegistry({}, fakeLog());
  const result = await registry.execute("search_files", { query: "Agentic AI in AppMageOS short", path: "." }, scopeFor(home));
  assert.deepEqual(result.namedFiles.map((f) => path.basename(f)), ["Agentic-AI-in-AppMageOS-short.mp4"]);
  assert.equal(result.matches.length, 1, "the content match is still there");
  assert.deepEqual(Object.keys(result).slice(0, 3), ["query", "path", "namedFiles"], "named files come before content matches");
});

// Run 19: ripgrep match lines are strings, and every one printed as "undefined:".
test("search_files output prints ripgrep lines and the files named like the query", async () => {
  const registry = new AgentToolRegistry({}, fakeLog());
  const text = registry.formatOutput("search_files", { query: "Archive", path: "/home/u", namedFiles: ["/home/u/Documents/AppMageTest/Archive/a.txt"], matches: ["/home/u/notes.txt:3: see the Archive folder"], count: 1 });
  assert.match(text, /named: \/home\/u\/Documents\/AppMageTest\/Archive\/a.txt/u);
  assert.match(text, /\/home\/u\/notes.txt:3: see the Archive folder/u);
  assert.doesNotMatch(text, /undefined/u);
  assert.match(registry.formatOutput("search_files", { query: "zzz", path: "/home/u", matches: [], count: 0 }), /Nothing matches "zzz"/u);
});

test("writing nothing over a file with content is refused (it is not a delete)", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "write-empty-"));
  const file = path.join(home, "notes.txt");
  fs.writeFileSync(file, "milk, eggs");
  const registry = new AgentToolRegistry({}, fakeLog());
  const out = await registry._writeFile({ path: file, content: "" }, scopeFor(home));
  assert.match(String(out.error), /erase its contents/u);
  assert.equal(fs.readFileSync(file, "utf8"), "milk, eggs");
  const fresh = await registry._writeFile({ path: path.join(home, "empty.txt"), content: "" }, scopeFor(home));
  assert.equal(fresh.bytesWritten, 0, "a new empty file is still fine");
  fs.rmSync(home, { recursive: true, force: true });
});

test("an RPC that answers ok:false did not do it: the call reports failure, with the answer kept", async () => {
  // A deploy refused by the review returns its findings to the building agent.
  const registry = new AgentToolRegistry({ invokeRpc: async (method) => (method === "CreationRpc.deploy"
    ? { ok: false, code: "REVIEW_FINDINGS", deployed: false, error: "The review found 1 thing(s) to fix before it can be deployed.", findings: [{ severity: "blocker", text: "Dark text on the dark surface in dark mode." }] }
    : { ok: true, creations: [] }) }, fakeLog());
  registry.discovery = { readShard: async () => ({ methods: [{ id: "CreationRpc.deploy" }, { id: "CreationRpc.list" }] }) };
  const refused = await registry._osRpcCall({ method: "CreationRpc.deploy", params: { project: "widget-x" } });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "REVIEW_FINDINGS");
  assert.match(refused.result.findings[0].text, /Dark text/u);
  const fine = await registry._osRpcCall({ method: "CreationRpc.list", params: {} });
  assert.equal(fine.ok, true);
});

// s07 on the default VM 2026-12-11: the model wrote the invoice paths shell-escaped and every read failed
test("read_file takes a shell-escaped path as the name it means", async () => {
  const home = tmpHome();
  fs.mkdirSync(path.join(home, "Documents", "Invoices"), { recursive: true });
  fs.writeFileSync(path.join(home, "Documents", "Invoices", "2026-11-02 Tealbrook Fibre (Nov).txt"), "INR 4,130\n");
  const registry = new AgentToolRegistry({}, fakeLog());
  const result = await registry.execute("read_file", { path: "~/Documents/Invoices/2026-11-02\\ Tealbrook\\ Fibre\\ \\(Nov\\).txt" }, scopeFor(home));
  assert.equal(result.error, undefined, String(result.error));
  assert.match(JSON.stringify(result), /4,130/);
  const plain = await registry.execute("read_file", { path: "Documents/Invoices/2026-11-02 Tealbrook Fibre (Nov).txt" }, scopeFor(home));
  assert.equal(plain.error, undefined);
});

// b2 on the default VM 2026-12-10: a search for "invoices" found only transcript lines; the folder was named Invoices
test("search_files lists folders named like the query, from the file name index", async () => {
  const home = tmpHome();
  fs.mkdirSync(path.join(home, "Documents", "Invoices"), { recursive: true });
  fs.writeFileSync(path.join(home, "Documents", "Invoices", "2026-11-02 Tealbrook.txt"), "Total INR 4,130\n");
  fs.writeFileSync(path.join(home, "notes.txt"), "Zip last month's invoices.\n");
  const asked = [];
  const index = { search: async ({ q, under, kind }) => { asked.push(kind); return { ok: true, count: kind === "folder" ? 1 : 0, results: kind === "folder" ? [{ path: path.join(home, "Documents", "Invoices") }] : [] }; } };
  const registry = new AgentToolRegistry({ getService: async (n) => (n === "FileIndexService" ? index : null) }, fakeLog());
  // the content search as ripgrep answers it (not installed on every test host)
  registry._ripgrep = async () => ({ lines: [`${path.join(home, "notes.txt")}:1:Zip last month's invoices.`] });
  const result = await registry.execute("search_files", { query: "invoices" }, scopeFor(home));
  assert.deepEqual(result.namedFolders, [path.join(home, "Documents", "Invoices")], JSON.stringify(result));
  assert.ok(asked.includes("folder") && asked.includes("file"));
  assert.ok(result.matches.some((m) => m.includes("notes.txt")));
});
