// The always-current file name index -- client, session service, launcher/"find"
// provider, the Assistant's "files named", and the settings contract. The last test runs the real
// helper binary when it has been built (subsystems/web-runtime/file-index/target/release).
import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile, rename, access } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { FileIndexClient, fileIndexPaths } from "../src/server/search/FileIndexClient.js";
import FileIndexService, { normalizeFolder } from "../src/server/services/FileIndexService.js";
import { FileIndexSearchProvider } from "../src/server/search/providers/FileIndexSearchProvider.js";
import { FilesystemSearchProvider } from "../src/server/search/providers/FilesystemSearchProvider.js";
import { OmniSearchRegistry } from "../src/server/search/OmniSearchRegistry.js";
import { AgentToolRegistry } from "../src/server/ai/tools/AgentToolRegistry.js";
import { ALWAYS_HIDDEN } from "../src/server/ai/sandbox/AgentSandbox.js";
import { loadSettingsSchema, schemaDrift } from "../src/server/helpers/os-config/SettingsSchema.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const BINARY = path.resolve(here, "../../../file-index/target/release/appmage-file-index");
const log = { info() {}, warn() {}, error() {}, debug() {} };

function server(services) {
  return { getService: async (name) => services[name] ?? null };
}

/** A stand-in helper on a real unix socket: answers each request line with reply(request). */
async function fakeHelper(reply) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "fi-sock-"));
  const socketPath = path.join(dir, "index.sock");
  const seen = [];
  const srv = net.createServer((sock) => {
    let buf = "";
    sock.on("data", (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const req = JSON.parse(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        seen.push(req);
        const answer = reply(req);
        if (answer !== undefined) sock.write(`${JSON.stringify(answer)}\n`);
      }
    });
  });
  await new Promise((resolve) => srv.listen(socketPath, resolve));
  return { socketPath, seen, close: async () => { await new Promise((r) => srv.close(r)); await rm(dir, { recursive: true, force: true }); } };
}

test("the client asks over the socket and answers null when the index is not there or silent", async () => {
  const helper = await fakeHelper((req) => req.op === "search" ? { ok: true, results: [{ path: "/h/a.txt" }], count: 1 } : undefined);
  try {
    const client = new FileIndexClient(null, { socketPath: helper.socketPath, timeoutMs: 150 });
    const found = await client.search({ q: "a", limit: 5, under: "/h", kind: "file" });
    assert.equal(found.results[0].path, "/h/a.txt");
    assert.deepEqual(helper.seen[0], { op: "search", q: "a", limit: 5, under: "/h", kind: "file" });
    assert.equal(await client.status(), null, "no answer within the timeout is null");
  } finally { await helper.close(); }
  const gone = new FileIndexClient(null, { socketPath: "/nonexistent/fi.sock" });
  assert.equal(await gone.search({ q: "x" }), null);
});

test("the socket and config live directly in the runtime dir (not appmage/, which another unit deletes)", () => {
  assert.deepEqual(fileIndexPaths({ XDG_RUNTIME_DIR: "/run/user/1000" }), { socket: "/run/user/1000/appmage-file-index.sock", config: "/run/user/1000/appmage-file-index.json" });
});

function serviceWith({ settings = {}, owned = [], home = "/home/u", reply = () => ({ ok: true }) } = {}) {
  const providers = new Map([["studio", { id: "studio", ownedPaths: async () => owned }], ["calc", { id: "calc" }]]);
  const calls = [];
  const client = { reloadConfig: async () => { calls.push("reload"); return reply({ op: "reload-config" }); },
    search: async (q) => { calls.push(["search", q]); return reply({ op: "search", ...q }); }, status: async () => reply({ op: "status" }), rebuild: async () => reply({ op: "rebuild" }) };
  return { calls, make: (paths) => new FileIndexService(server({
    OSIdentityService: { getCurrentUser: () => ({ home }) },
    OSConfigurationService: { getSettings: async (name) => (name === "file-index" ? settings : {}) },
    OmniSearchService: { registry: { providers } },
  }), { paths, client }) };
}

test("the helper's configuration: home by default, private and provider-owned places never", async () => {
  const { make } = serviceWith({ owned: ["/home/u/Videos/Studio", "*.amstudio"], settings: { excludedFolders: ["~/Archive"], showHidden: true } });
  const config = await make({ socket: "/x", config: "/x" }).buildConfig();
  assert.deepEqual(config.roots, ["/home/u"]);
  assert.equal(config.enabled, true);
  assert.equal(config.showHidden, true);
  assert.ok(config.excludePaths.includes("/home/u/Archive"));
  assert.ok(config.excludePaths.includes("/home/u/Videos/Studio"));
  for (const rel of ALWAYS_HIDDEN) assert.ok(config.excludePaths.includes(path.join("/home/u", rel)), `${rel} is always excluded`);
  assert.deepEqual(config.excludeSuffixes, [".amstudio"]);
  const included = await serviceWith({ settings: { includedFolders: ["~/Work", "relative/nope", "/data/Photos"], enabled: false } }).make({ socket: "/x", config: "/x" }).buildConfig();
  assert.deepEqual(included.roots, ["/home/u/Work", "/data/Photos"]);
  assert.equal(included.enabled, false);
  assert.equal(normalizeFolder("/", "/home/u"), null);
});

test("configure writes the file once per change, atomically, and asks the helper to reload", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "fi-cfg-"));
  try {
    const { make, calls } = serviceWith();
    const service = make({ socket: path.join(dir, "s"), config: path.join(dir, "appmage-file-index.json") });
    await service.configure();
    await service.configure();
    const written = JSON.parse(await readFile(path.join(dir, "appmage-file-index.json"), "utf8"));
    assert.deepEqual(written.roots, ["/home/u"]);
    assert.deepEqual(calls, ["reload", "reload"]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("search through the service is null when the index is disabled or not answering", async () => {
  assert.equal(await serviceWith({ reply: () => ({ ok: true, enabled: false, results: [] }) }).make({}).search({ q: "x" }), null);
  assert.equal(await serviceWith({ reply: () => null }).make({}).search({ q: "x" }), null);
});

test("launcher and find: indexed files come back as Files things, typed paths stay with the path completer", async () => {
  const index = { home: async () => "/home/u", search: async ({ q, kind }) => ({ ok: true, results: [
    { path: "/home/u/Documents/Tax Report.pdf", name: "Tax Report.pdf", kind: "file", match: "prefix", depth: 1 },
    { path: "/home/u/Taxes", name: "Taxes", kind: "folder", match: "prefix", depth: 0 }].filter((r) => !kind || r.kind === kind), seenQuery: q }) };
  const provider = new FileIndexSearchProvider(server({ FileIndexService: index }));
  const results = await provider.search("tax report");
  assert.equal(results[0].ref.kind, "file");
  assert.equal(results[0].ref.app, "org.appmage.Files");
  assert.equal(results[0].ref.id, "/home/u/Documents/Tax Report.pdf");
  assert.equal(results[0].subtitle, "~/Documents/Tax Report.pdf");
  assert.equal(results[1].ref.kind, "folder");
  assert.deepEqual((await provider.search("the taxes folder")).map((r) => r.ref.kind), ["folder"]);
  assert.deepEqual(await provider.search("~/Doc"), []);
  assert.deepEqual(await provider.search("tax", { mention: true }), [], "never guesses that a message mentions a file");
  // A whole file name with its extension in a message is a mention ([Named here]); case-insensitive.
  const named = await provider.search("please email tax report.pdf and Taxes to Ana", { mention: true });
  assert.deepEqual(named.map((r) => r.ref.id), ["/home/u/Taxes"], "\"report.pdf\" is not the whole name \"Tax Report.pdf\"; the one Taxes folder is named");
  // Run 27: a folder named in the request ("in AppMageTest") is a mention, so the path is
  // known rather than guessed (~/AppMageTest); a name many folders share is not.
  const FOLDERS = { AppMageTest: [{ path: "/home/u/Documents/AppMageTest", name: "AppMageTest", kind: "folder", match: "exact" }],
    Archive: [{ path: "/home/u/Documents/AppMageTest/Archive", name: "Archive", kind: "folder", match: "exact" }],
    Photos: ["a", "b", "c"].map((d) => ({ path: `/home/u/${d}/Photos`, name: "Photos", kind: "folder", match: "exact" })) };
  const folders = (name) => FOLDERS[Object.keys(FOLDERS).find((k) => k.toLowerCase() === String(name).toLowerCase())] || [];
  const byName = new FileIndexSearchProvider(server({ FileIndexService: { home: async () => "/home/u", search: async ({ q, kind }) => ({ ok: true, results: kind === "folder" ? folders(q) : [] }) } }));
  assert.deepEqual((await byName.search("make todo.txt in AppMageTest that says hi", { mention: true })).map((r) => r.ref.id), ["/home/u/Documents/AppMageTest"]);
  assert.deepEqual((await byName.search("move it to the archive folder", { mention: true })).map((r) => r.ref.kind), ["folder"]);
  assert.deepEqual(await byName.search("put it in Photos", { mention: true }), [], "three Photos folders: not a mention");
  assert.deepEqual(await byName.search("Archive this", { mention: true }), [], "the first word of a sentence is not a name");
  const exact = new FileIndexSearchProvider(server({ FileIndexService: { home: async () => "/home/u", search: async () => ({ ok: true, results: [
    { path: "/home/u/Documents/letter.docx", name: "letter.docx", kind: "file", match: "exact", depth: 1 },
    { path: "/home/u/Documents/letter.docx.bak", name: "letter.docx.bak", kind: "file", match: "prefix", depth: 1 }] }) } }));
  assert.deepEqual((await exact.search("send Letter.docx to Ana", { mention: true })).map((r) => r.ref.id), ["/home/u/Documents/letter.docx"]);
  await assert.rejects(new FileIndexSearchProvider(server({})).search("tax"), /not running/u);
  assert.ok(FileIndexSearchProvider.actions.file.includes("cmd:files read"));
});

test("files are found once: the index provides them to find, the path completer no longer does", async () => {
  assert.equal(FileIndexSearchProvider.ownThings, true);
  assert.equal(FilesystemSearchProvider.ownThings, false);
  const registry = new OmniSearchRegistry(server({}));
  await registry.initialize({ providers: {} });
  assert.ok(registry.getProvider("file-index"), "registered with the launcher's providers");
  await registry.destroy();
});

test("the Assistant's files named uses the index when it covers the folder, ripgrep otherwise", async () => {
  const asked = [];
  let covered = true;
  const index = { search: async (q) => { asked.push(q); return { ok: true, building: false, covered, count: 3, results: [{ path: "/home/u/a-report.pdf" }, { path: "/home/u/x/report-2.txt" }] }; } };
  const registry = new AgentToolRegistry(server({ FileIndexService: index }), log);
  const ripgrep = [];
  registry._ripgrep = async (args) => { ripgrep.push(args); return { lines: ["/home/u/from-rg.txt"] }; };
  const scope = { homeDir: "/home/u", extraRoots: new Set() };
  const viaIndex = await registry._searchFiles({ query: "report", names: true }, scope);
  assert.deepEqual(viaIndex.files, ["/home/u/a-report.pdf", "/home/u/x/report-2.txt"]);
  assert.equal(viaIndex.more, 1, "the index's exact count keeps 'more' right");
  assert.equal(ripgrep.length, 0, "no disk walk when the index answers");
  assert.deepEqual(asked[0], { q: "*report*", under: "/home/u", kind: "file", limit: 201 });
  covered = false;
  const viaDisk = await registry._searchFiles({ query: "report", names: true }, scope);
  assert.deepEqual(viaDisk.files, ["/home/u/from-rg.txt"]);
  assert.equal(ripgrep.length, 1);
});

test("file-index settings are described for the catalogue and match their defaults", async () => {
  const schema = await loadSettingsSchema();
  const defaults = JSON.parse(await readFile(path.resolve(here, "../src/server/defaults/file-index.json"), "utf8"));
  assert.deepEqual(schemaDrift(schema, "file-index", defaults), { undescribed: [], missing: [] });
  assert.equal(defaults.enabled, true, "on by default");
  assert.equal(defaults.showHidden, false);
});

test("with the real helper: a file saved a moment ago is found, renamed and deleted ones follow", { skip: !(await access(BINARY).then(() => true, () => false)) && "helper binary not built" }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "fi-live-"));
  const home = path.join(dir, "home");
  await mkdir(path.join(home, "Documents"), { recursive: true });
  await mkdir(path.join(home, ".ssh"), { recursive: true });
  await writeFile(path.join(home, ".ssh", "id_secret"), "");
  await writeFile(path.join(home, "Documents", "old-notes.txt"), "");
  const paths = { socket: path.join(dir, "fi.sock"), config: path.join(dir, "fi.json") };
  const child = spawn(BINARY, ["--config", paths.config, "--socket", paths.socket], { stdio: ["ignore", "ignore", "pipe"] });
  try {
    const client = new FileIndexClient(null, { socketPath: paths.socket, timeoutMs: 2000 });
    for (let i = 0; i < 100 && !(await client.status({ timeoutMs: 200 })); i++) await new Promise((r) => setTimeout(r, 20));
    const service = new FileIndexService(server({ OSIdentityService: { getCurrentUser: () => ({ home }) }, OSConfigurationService: { getSettings: async () => ({ showHidden: true }) } }), { paths, client });
    await service.configure();
    for (let i = 0; i < 200 && (await client.status()).building; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal((await service.search({ q: "notes" })).results[0].name, "old-notes.txt");
    assert.equal((await service.search({ q: "id_secret" })).count, 0, "the private set stays out even with hidden files shown");
    await writeFile(path.join(home, "Documents", "fresh-invoice.pdf"), "");
    assert.equal((await service.search({ q: "fresh invoice" })).results[0].path, path.join(home, "Documents", "fresh-invoice.pdf"));
    await rename(path.join(home, "Documents", "fresh-invoice.pdf"), path.join(home, "paid-invoice.pdf"));
    const after = await service.search({ q: "invoice" });
    assert.deepEqual(after.results.map((r) => r.name), ["paid-invoice.pdf"]);
    await rm(path.join(home, "paid-invoice.pdf"));
    assert.equal((await service.search({ q: "invoice" })).count, 0);
    const status = await service.status();
    assert.equal(status.running, true);
    assert.ok(status.entries >= 2);
  } finally {
    child.kill("SIGTERM");
    await rm(dir, { recursive: true, force: true });
  }
});

test("a file inside a folder linked to a project names that project in its ref", async () => {
  const index = { home: async () => "/home/u", search: async () => ({ ok: true, results: [
    { path: "/home/u/Work/garden/plan.md", name: "plan.md", kind: "file", match: "prefix", depth: 2 },
    { path: "/home/u/Work/gardening-notes.md", name: "gardening-notes.md", kind: "file", match: "prefix", depth: 1 },
    { path: "/home/u/Work/garden", name: "garden", kind: "folder", match: "prefix", depth: 1 }] }) };
  const projects = {
    changeCount: 1,
    listWorkspaces: async () => ({ projects: [{ id: "garden", title: "Garden Plan" }, { id: "misc" }] }),
    listAssociatedFolders: async (id) => (id === "garden" ? [{ id: "f1", path: "/home/u/Work/garden" }] : []),
  };
  const results = await new FileIndexSearchProvider(server({ FileIndexService: index, ProjectWorkspaceService: projects })).search("garden plan");
  const byId = Object.fromEntries(results.map((r) => [r.ref.id, r.ref]));
  assert.equal(byId["/home/u/Work/garden/plan.md"].project, "garden");
  assert.equal(byId["/home/u/Work/garden/plan.md"].projectTitle, "Garden Plan");
  assert.equal(byId["/home/u/Work/garden"].project, "garden", "the linked folder itself");
  assert.equal(byId["/home/u/Work/gardening-notes.md"].project, undefined, "a sibling whose name only starts the same is not inside");
});
