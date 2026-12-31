import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import fs from "node:fs";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { FileSearchSession, fileSearchSession, namePattern, searchArguments } from "../../system-ui-server/src/server/helpers/file-search-session.js";
import { FilesSearchModel } from "../src/client/FilesSearchModel.js";
import { filesContract } from "./helpers/files-component-fixture.js";
import { OsFileManagerApp } from "../src/client/components/OsFileManagerApp.js";

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
test("actual human query parser recognizes whole directives, not the ext substring inside text", () => {
  const app = { searchMode: "name", searchRecursive: true, run: (id, input) => ({ id, input }) };
  const parse = query => OsFileManagerApp.prototype.handleSearchInput.call(app, query);
  assert.deepEqual(parse("text:synthetic contract"), { id: "files.search.start", input: { query: "synthetic contract", mode: "content", recursive: true } });
  assert.deepEqual(parse("ext:txt text:synthetic contract"), { id: "files.search.start", input: { query: "synthetic contract", mode: "content", recursive: true, extension: "txt" } });
  assert.equal(parse("context:words").input.query, "context:words");
  assert.equal(parse("myext:words").input.query, "myext:words");
  assert.equal(parse("").id, "files.search.clear");
});
async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "appmage-search-"));
  const events = [], handlers = new Map();
  const socket = { id: "connection-one", emit: (topic, data) => { events.push({ topic, data }); }, on: (topic, fn) => handlers.set(topic, fn) };
  const children = [];
  const spawnChild = (bin, args) => {
    const child = new EventEmitter();
    Object.assign(child, { stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null, bin, args, kills: 0,
      close(code = 0) { this.exitCode = code; this.stdout.end(); this.stderr.end(); this.emit("close", code, null); },
      kill() { this.kills++; this.signalCode = "SIGKILL"; this.stdout.end(); this.stderr.end(); this.emit("close", null, "SIGKILL"); return true; }
    });
    children.push(child); return child;
  };
  const session = new FileSearchSession(socket, { spawnChild, deadlineMs: 5000 });
  const start = async (searchContent = false, searchId = `search-${children.length}`) => session.start({ searchId, query: "needle", directoryPath: root, searchContent, recursive: true });
  const wait = async id => {
    for (let count = 0; count < 2000 && session.status(id).phase === "running"; count++) await delay(5);
    assert.notEqual(session.status(id).phase, "running", "owned native job must reach a terminal phase");
    return session.status(id, { limit: 10, includeContent: true });
  };
  return { root, session, start, wait, events, handlers, socket, children, spawnChild, cleanup: async () => { session.dispose(); await rm(root, { recursive: true, force: true }); } };
}

test("native arguments isolate option-shaped queries and constrain extension/depth", () => {
  for (const searchContent of [false, true]) {
    const { args } = searchArguments({ query: "--help", directoryPath: "/tmp/test", searchContent, recursive: false, filters: { extension: "txt" } });
    assert.deepEqual(args.slice(-3), ["--", "--help", "/tmp/test"]);
    assert.ok(args.includes("--max-depth"));
    assert.ok(args.includes(searchContent ? "--json" : "--print0"));
  }
  const own = searchArguments({ query: "--absolute-path", directoryPath: "/tmp/test", searchContent: false });
  assert.deepEqual(own.args.slice(-3), ["--", "--absolute-path", "/tmp/test"]);
  assert.throws(() => searchArguments({ query: "x", directoryPath: "/tmp", filters: { extension: "txt,*.secret" } }), { code: "INVALID_SEARCH_INPUT" });
});

test("FILES-11: a name is searched as typed; only a * makes a pattern, over the whole name", () => {
  const finds = (query, name) => { const [mode, pattern] = namePattern(query); return mode === "--fixed-strings" ? name.toLowerCase().includes(pattern.toLowerCase()) : new RegExp(pattern, "iu").test(name); };
  for (const [query, yes, no] of [["*.pdf", "Bill.PDF", "a.pdf.txt"], ["notes (1)", "my notes (1).md", "notes 1.md"], ["c++", "c++.txt", "ccc"], ["what?", "what?.txt", "whats.txt"],
    ["report*", "Report 2.odt", "my report"], ["a[1]*.t?t", "a[1] x.txt", "a1 x.txt"], ["$x*", "$x.y", "x"]]) {
    assert.ok(finds(query, yes), `${query} finds ${yes}`);
    assert.ok(!finds(query, no), `${query} does not find ${no}`);
  }
  assert.ok(searchArguments({ query: "c++", directoryPath: "/tmp", searchContent: true }).args.includes("--fixed-strings"));
});

const hostHasFd = process.env.APPMAGE_RELEASE_CHECKS === "1" || spawnSync("fd", ["--version"], { stdio: "ignore" }).status === 0;
test("FILES-11: the real name search finds *.pdf, c++ and notes (1)", { skip: hostHasFd ? false : "fd is not installed on this host" }, async () => {
  const f = await fixture();
  f.session.spawnChild = spawn;
  try {
    for (const name of ["Bill.PDF", "c++.txt", "notes (1).md", "other"]) await writeFile(`${f.root}/${name}`, "");
    for (const [index, [query, name]] of [["*.pdf", "Bill.PDF"], ["c++", "c++.txt"], ["notes (1)", "notes (1).md"]].entries()) {
      await f.session.start({ searchId: `search-name-${index}`, query, directoryPath: f.root, searchContent: false });
      const found = await f.wait(`search-name-${index}`);
      assert.deepEqual([found.phase, found.rows.map(row => row.path)], ["completed", [`${f.root}/${name}`]], query);
    }
  } finally { await f.cleanup(); }
});

test("a query that looks like an option of the search program is searched for", async () => {
  const f = await fixture();
  try {
    await f.session.start({ searchId: "search-0", query: "--absolute-path", directoryPath: f.root, searchContent: false });
    assert.deepEqual(f.children[0].args.slice(-3), ["--", "--absolute-path", "."]);
  } finally { await f.cleanup(); }
});

test("filename NUL framing survives UTF-8 chunk splits, newlines, colons and folders", async () => {
  const f = await fixture();
  try {
    const file = path.join(f.root, "é:needle\n.txt"), folder = path.join(f.root, "needle-folder");
    await writeFile(file, "data"); await mkdir(folder);
    await f.start(); const child = f.children[0];
    const bytes = Buffer.from(`${file}\0${folder}\0`);
    const split = bytes.indexOf(Buffer.from("é")) + 1;
    child.stdout.write(bytes.subarray(0, split)); child.stdout.write(bytes.subarray(split)); child.close();
    const result = await f.wait("search-0");
    assert.equal(result.phase, "completed");
    assert.deepEqual(result.rows.map(row => row.path), [file, folder]);
    assert.equal(result.rows[1].isDir, true);
    assert.equal(f.events.at(-1).topic, "search-completed");
    assert.equal(f.events.at(-1).data.count, 2);
  } finally { await f.cleanup(); }
});

test("content JSON frames preserve path identity and do not split colon-bearing text", async () => {
  const f = await fixture();
  try {
    const file = path.join(f.root, "needle:\n.txt");
    await f.start(true);
    const event = { type: "match", data: { path: { text: file }, lines: { text: "x:needle:value\n" }, line_number: 3, submatches: [{ start: 2 }] } };
    const bytes = Buffer.from(JSON.stringify(event));
    f.children[0].stdout.write(bytes.subarray(0, 13)); f.children[0].stdout.write(bytes.subarray(13)); f.children[0].close();
    const result = await f.wait("search-0");
    assert.deepEqual(result.rows[0], { path: file, name: path.basename(file), isDir: false, line: 3, column: 3, content: "x:needle:value" });
    assert.ok(!Object.hasOwn(f.session.status("search-0", { limit: 1 }).rows[0], "content"));
  } finally { await f.cleanup(); }
});

test("a search that is cancelled while it looks at a result leaves no folder open", async () => {
  const f = await fixture();
  try {
    await mkdir(path.join(f.root, "a/b/c"), { recursive: true }); await writeFile(path.join(f.root, "a/b/c/needle"), "x");
    const open = () => fs.readdirSync("/proc/self/fd").length, before = open(), real = fs.promises.open;
    let reached, go; const there = new Promise(resolve => { reached = resolve; }), held = new Promise(resolve => { go = resolve; });
    await f.start();
    fs.promises.open = async (at, ...rest) => { const handle = await real(at, ...rest); if (String(at).endsWith("/b")) { reached(); await held; } return handle; };
    try {
      f.children[0].stdout.write(Buffer.from(`${path.join(f.root, "a/b/c/needle")}\0`));
      await there; f.session.cancel("search-0"); await delay(50);
      go(); await delay(100);
    } finally { fs.promises.open = real; }
    assert.equal(f.session.status("search-0").phase, "cancelled");
    assert.ok(open() <= before, `${open()} open, ${before} before`); // fewer: one of an earlier test closed meanwhile
  } finally { await f.cleanup(); }
});

test("native errors and stderr never turn into exhaustive empty success; rg no-match does", async () => {
  const f = await fixture();
  try {
    await f.start(true, "search-error"); f.children[0].close(2);
    assert.equal((await f.wait("search-error")).phase, "failed");
    await f.start(true, "search-empty"); f.children[1].close(1);
    assert.equal((await f.wait("search-empty")).phase, "completed");
    await f.start(false, "search-partial"); f.children[2].stderr.write("permission denied"); f.children[2].close(0);
    assert.equal((await f.wait("search-partial")).errorCode, "SEARCH_PROCESS_FAILED");
    await f.start(false, "search-missing"); f.children[3].emit("error", Object.assign(new Error("missing"), { code: "ENOENT" }));
    assert.equal((await f.wait("search-missing")).errorCode, "NATIVE_SEARCH_UNAVAILABLE");
  } finally { await f.cleanup(); }
});

test("cancel uses the owned child handle and stops all late output", async () => {
  const f = await fixture();
  try {
    await f.start();
    assert.equal(f.session.cancel("search-0").phase, "cancelled");
    assert.equal(f.children[0].kills, 1);
    assert.throws(() => f.session.cancel("search-foreign"), { code: "TARGET_NOT_FOUND" });
    await delay(10);
    assert.equal(f.session.status("search-0").phase, "cancelled");
    assert.equal(f.events.filter(event => event.topic === "search-completed").length, 1);
  } finally { await f.cleanup(); }
});

test("separate RPC facades share only the same connection and disconnect retires ownership", () => {
  const owner = {}, callbacks = [];
  const facade = id => ({ id, emit() {}, on: (_topic, fn) => callbacks.push(fn) });
  const first = fileSearchSession(owner, facade("one"));
  assert.equal(fileSearchSession(owner, facade("one")), first);
  assert.notEqual(fileSearchSession(owner, facade("two")), first);
  callbacks[0]();
  assert.equal(first.closed, true);
  assert.notEqual(fileSearchSession(owner, facade("one")), first);
  callbacks.slice(1).forEach(fn => fn());
});

test("admission rejects duplicate IDs, foreign paths and a third running search without adopting ownership", async () => {
  const f = await fixture();
  try {
    await f.start(false, "search-first");
    await assert.rejects(f.start(false, "search-first"), { code: "SEARCH_ID_CONFLICT" });
    await f.start(false, "search-second");
    await assert.rejects(f.start(false, "search-third"), { code: "SEARCH_BUSY" });
    assert.equal(f.children.length, 2);
    f.children[0].stdout.write("/outside/needle\0");
    assert.equal((await f.wait("search-first")).errorCode, "INVALID_SEARCH_OUTPUT");
    assert.equal(f.children[0].kills, 1);
    assert.equal(f.session.status("search-second").phase, "running");
  } finally { await f.cleanup(); }
});

test("bounds kill excessive output and expose truncation, timeout and malformed frames", async () => {
  const f = await fixture();
  try {
    await f.start(true);
    for (let index = 0; index < 501; index++) f.children[0].stdout.write(`${JSON.stringify({ type: "match", data: { path: { text: `${f.root}/x` }, lines: { text: "needle" }, line_number: index + 1, submatches: [] } })}\n`);
    const bounded = await f.wait("search-0");
    assert.equal(bounded.count, 500); assert.equal(bounded.truncated, true); assert.equal(f.children[0].kills, 1);
    await f.start(false, "search-invalid"); f.children[1].stdout.write(`${f.root}/not-terminated`); f.children[1].close();
    assert.equal((await f.wait("search-invalid")).errorCode, "INVALID_SEARCH_OUTPUT");
    f.session.deadlineMs = 10;
    await f.start(false, "search-timeout");
    assert.equal((await f.wait("search-timeout")).errorCode, "SEARCH_TIMEOUT");
    assert.throws(() => f.session.status("search-0", { limit: 100 }), { code: "INVALID_SEARCH_INPUT" });
  } finally { await f.cleanup(); }
});

// Integration case: needs a real ripgrep on PATH (the OS image ships it). A host
// without one reports this case as skipped rather than as a Files failure.
const hostHasRipgrep = process.env.APPMAGE_RELEASE_CHECKS === "1" || spawnSync("rg", ["--version"], { stdio: "ignore" }).status === 0; // the release check skips nothing

test("real ripgrep JSON search handles leading hyphens, depth, extension, signs and no results", { skip: hostHasRipgrep ? false : "ripgrep (rg) is not installed on this host" }, async () => {
  const f = await fixture();
  f.session.spawnChild = spawn;
  try {
    await writeFile(`${f.root}/colon:é.txt`, "--help\nneedle\n");
    await mkdir(`${f.root}/nested`); await writeFile(`${f.root}/nested/other.txt`, "needle\n");
    await f.session.start({ searchId: "search-real", query: "--help", directoryPath: f.root, searchContent: true, recursive: false, filters: { extension: "txt" } });
    const result = await f.wait("search-real"); assert.equal(result.phase, "completed"); assert.equal(result.count, 1); assert.equal(result.rows[0].path, `${f.root}/colon:é.txt`);
    await writeFile(`${f.root}/signs.txt`, "use c++ [here]\n");
    for (const [index, query] of ["[", "c++", "c++ [here]"].entries()) {
      await f.session.start({ searchId: `search-signs-${index}`, query, directoryPath: f.root, searchContent: true });
      const found = await f.wait(`search-signs-${index}`);
      assert.deepEqual([found.phase, found.count], ["completed", 1], query);
    }
  } finally { await f.cleanup(); }
});

test("component command start verifies admission, not completion; results are owner-verified and private", async () => {
  const f = await fixture();
  let model;
  const app = { activeTabId: "tab-1", currentPath: f.root, searchMode: "name", searchRecursive: true, searchResults: [], browser: { setItems(items) { this.items = items; } }, statusBar: { setSearchLoading() {}, setStats() {} }, handleSelectionChanged() {}, log: { warn() {} } };
  const domain = { app, alive: true, ready: true, live: () => app, notify() {}, subscribe: () => () => {}, rpc: async (method, input) => {
    if (method.endsWith("searchFiles")) return f.session.start(input);
    if (method.endsWith("cancelSearch")) return f.session.cancel(input.searchId);
    return f.session.status(input.searchId, input);
  } };
  f.socket.emit = (topic, data) => model.accept(topic === "search-result-chunk" ? "chunk" : "terminal", data);
  model = new FilesSearchModel(domain);
  const contract = filesContract(domain, model);
  try {
    const started = await contract.execute("files.search.start", { query: "needle" });
    assert.equal(started.verification.passed, true);
    assert.equal(started.verification.evidence.scope, "search-admission-not-completion");
    assert.equal(model.snapshot().phase, "running");
    const file = `${f.root}/needle.txt`; await writeFile(file, "owned");
    f.children[0].stdout.write(`${file}\0`); f.children[0].close();
    await f.wait(started.result.searchId);
    assert.equal(model.snapshot().phase, "completed");
    assert.equal(contract.read("files.search.state").value.phase, "completed");
    assert.equal(contract.read("files.search.results", { searchId: started.result.searchId }).value.count, 1);
    assert.equal((await contract.execute("files.search.inspect", { searchId: started.result.searchId })).result.phase, "completed");
    assert.throws(() => contract.read("files.search.results", { searchId: started.result.searchId, limit: 11 }), { code: "INVALID_COMMAND_INPUT" });
    assert.ok(!JSON.stringify(contract.read("files.search.state")).includes("needle"), "general state excludes query and filenames");
    assert.equal((await model.owner(started.result.searchId, { limit: 1 })).rows[0].path, file);
    app.activeTabId = "another-tab";
    await assert.rejects(model.owner(started.result.searchId), { code: "STALE_TARGET" });
  } finally { await model.retire(); contract.destroy(); await f.cleanup(); }
});

test("late admission after tab change cancels the exact owned child and does not replace new UI state", async () => {
  const f = await fixture();
  let admitted;
  const app = { activeTabId: "tab-1", currentPath: f.root, searchMode: "name", searchRecursive: true, searchResults: [], browser: { setItems() {} }, statusBar: { setSearchLoading() {}, setStats() {} }, handleSelectionChanged() {}, log: { warn() {} } };
  const domain = { app, alive: true, ready: true, live: () => app, notify() {}, rpc: async (method, input) => {
    if (method.endsWith("searchFiles")) {
      const result = await f.session.start(input);
      await new Promise(resolve => { admitted = resolve; });
      return result;
    }
    return f.session.cancel(input.searchId);
  } };
  const model = new FilesSearchModel(domain);
  try {
    const starting = model.start({ query: "needle" });
    const rejected = assert.rejects(starting, { code: "STALE_TARGET" });
    while (!admitted) await delay(1);
    app.activeTabId = "tab-new";
    admitted(); await rejected;
    assert.equal(f.children[0].kills, 1);
    assert.equal(f.session.status(model.current.searchId).phase, "cancelled");
    model.accept("chunk", { searchId: model.current.searchId, matches: [{ path: `${f.root}/old`, name: "old" }] });
    assert.deepEqual(app.searchResults, []);
  } finally { await model.retire(); await f.cleanup(); }
});

/** A search whose program never starts, as on a system that refuses it. */
async function failing() {
  const lines = [], f = await fixture();
  const session = new FileSearchSession(f.socket, { retainMs: 5000, logger: { warn: (text, fields) => lines.push({ text, ...fields }) }, spawnChild: () => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null, kill() {} });
    setTimeout(() => { child.emit("error", Object.assign(new Error("refused"), { code: "EACCES" })); child.stdout.end(); }, 5);
    return child;
  } });
  return { ...f, session, lines, cleanup: async () => { session.dispose(); await f.cleanup(); } };
}

test("a failed search is an error for whoever asks what it found, and the log says why without a name", async () => {
  const f = await failing();
  try {
    const { default: FileManagerRpc } = await import("../../system-ui-server/src/server/rpc/FileManagerRpc.js");
    const appServer = {}, rpc = Object.assign(Object.create(FileManagerRpc.prototype), { appServer, socket: f.socket });
    await f.session.start({ searchId: "search-failing", query: "secretword", directoryPath: f.root, searchContent: false });
    while (f.session.status("search-failing").phase === "running") await delay(2);
    assert.throws(() => f.session.read("search-failing"), { code: "SEARCH_FAILED" });
    fileSearchSession(appServer, f.socket).read = () => { throw Object.assign(new Error("asked"), { code: "ASKED_THROUGH_READ" }); };
    await assert.rejects(rpc.getSearchStatus({ searchId: "search-failing" }), { code: "ASKED_THROUGH_READ" });
    assert.equal(f.lines.length, 1);
    assert.deepEqual([f.lines[0].code, f.lines[0].notStarted, f.lines[0].mode], ["SEARCH_FAILED", "EACCES", "name"]);
    assert.ok(!JSON.stringify(f.lines).includes("secretword") && !JSON.stringify(f.lines).includes(f.root));
  } finally { await f.cleanup(); }
});

test("a failed search says so with Try again: no 'No files found', no code, and no empty list for an agent", async () => {
  const { FileBrowser } = await import("../src/client/components/FileBrowser.js"), { FileStatusBar } = await import("../src/client/components/FileStatusBar.js");
  const el = (tag, className = "", text = "") => ({ tag, className, own: text, children: [], attributes: {}, listeners: {}, append(...nodes) { this.children.push(...nodes); }, appendChild(node) { this.children.push(node); return node; },
    replaceChildren() { this.children = []; }, setAttribute(name, value) { this.attributes[name] = value; }, addEventListener(type, run) { this.listeners[type] = run; }, get text() { return this.own + this.children.map(child => child.text).join(" "); } });
  const f = await failing(), container = el("div"), bar = Object.assign(Object.create(FileStatusBar.prototype), { container: el("div"), t: text => text, el });
  const ran = [], browser = Object.assign(Object.create(FileBrowser.prototype), { container, items: [], _previews: { clear() {} }, t: text => text, el, setItems(items) { this.items = items; this.render(); } });
  const app = { activeTabId: "tab-1", currentPath: f.root, searchMode: "name", searchRecursive: true, searchResults: [], browser, handleSelectionChanged() {}, log: { warn() {} }, run: (id, input) => ran.push([id, input]),
    statusBar: { setSearchLoading() {}, setStats() {}, setSearchError: (...args) => { bar.renders = true; bar.setSearchError(...args); } } };
  bar.app = app; browser.app = app; bar.render = function render() { this.container.replaceChildren(); if (this.searchError) FileStatusBar.prototype.render.call(this); };
  Object.assign(bar, { items: [], selected: [], tasks: [] });
  let model;
  const domain = { app, alive: true, live: () => app, notify() {}, rpc: async (method, input) => (method.endsWith("searchFiles") ? f.session.start(input) : method.endsWith("getSearchStatus") ? f.session.read(input.searchId) : f.session.cancel(input.searchId)) };
  f.socket.emit = (topic, data) => model.accept(topic === "search-result-chunk" ? "chunk" : "terminal", data);
  app.searchModel = model = new FilesSearchModel(domain);
  try {
    const { searchId } = await model.start({ query: "needle", extension: "txt" });
    assert.equal(container.text.trim(), "Searching…", "nothing is said to be missing while it goes on");
    while (model.snapshot().phase === "running") await delay(2);
    assert.match(container.text, /The search didn't work\./u);
    assert.ok(!/No files found/u.test(container.text) && !/[A-Z]+_[A-Z]+/u.test(container.text + bar.container.text), container.text + bar.container.text);
    assert.match(bar.container.text, /The search didn't work\./u);
    assert.throws(() => model.results({ searchId }), { code: "SEARCH_FAILED" });
    await model.cancel({ searchId });
    assert.equal(await model.ended(searchId), true, "a failed search counts as ended when it is cancelled");
    container.children[0].children.at(-1).listeners.click();
    assert.deepEqual(ran, [["files.search.start", { query: "needle", mode: "name", recursive: true, extension: "txt" }]]);
    app.searchResults.push({ path: "/a", name: "a" }); model.publish();
    assert.match(bar.container.text, /Some results may be missing/u);
    assert.equal(model.results({ searchId }).rows.length, 1, "what it found before stays");
  } finally { await model.retire(); await f.cleanup(); }
});
