// A search answers at once with what it has, and says which sources are still searching or failed. Slower ones follow, to
// the page that asked and to no other. The launcher once said "No matches found" for "Machines", an app that was there: every
// source not finished after a quarter of a second was dropped, and nobody was told.
import { test, expect } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import OmniSearchService from "../src/server/services/OmniSearchService.js";
import OmniSearchRpc from "../src/server/rpc/OmniSearchRpc.js";
import AIAgentService from "../src/server/services/AIAgentService.js";
import OSConfigurationService from "../src/server/services/OSConfigurationService.js";
import { AppsSearchProvider } from "../src/server/search/providers/AppsSearchProvider.js";
import ClipboardService from "../src/server/services/ClipboardService.js";
import { ClipboardSearchProvider } from "../src/server/search/providers/ClipboardSearchProvider.js";
import { FileIndexSearchProvider } from "../src/server/search/providers/FileIndexSearchProvider.js";
import { ProjectsSearchProvider } from "../src/server/search/providers/ProjectsSearchProvider.js";
import { MachinesSearchProvider } from "../src/server/search/providers/MachinesSearchProvider.js";
import { createCommandRegistry } from "../src/server/ai/commands/index.js";

const after = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = { info() {}, warn() {}, error() {}, debug() {} };
const provider = (id, waitMs, fields = {}) => ({ id, priority: 20, constructor: { ownThings: true, actions: {}, holds: { none: "stand-in of this test" } },
  search: async () => { await after(waitMs); return [{ id: `${id}:1`, providerId: id, title: id, score: 100, ref: { kind: "thing", app: id, id } }]; }, ...fields });
const broken = (id = "broken") => ({ ...provider(id, 0), search: async () => { throw new Error("disk I/O error"); } });

function search(...providers) {
  const everybody = [];
  const appServer = { getService: async (name) => (name === "OmniSearchService" ? service : null), io: { emit: (...event) => everybody.push(event), to: () => ({ emit: (...event) => everybody.push(event) }) } };
  const service = new OmniSearchService(appServer);
  service.registry = { config: {}, getActiveProviders: () => providers, getProvider: (id) => providers.find((p) => p.id === id) };
  const sent = [];
  const rpc = new OmniSearchRpc({ socket: { id: "one", emit: (topic, data) => sent.push([topic, data]) } }, appServer);
  return { rpc, sent, everybody, service };
}

test("a source that takes 400 ms doesn't hold the quick ones; its results follow, then the end", async () => {
  const { rpc, sent, everybody } = search(provider("fast", 1), provider("slow", 400));
  const started = performance.now();
  const answer = await rpc.query({ query: "Files", searchId: "a" });
  expect(performance.now() - started).toBeLessThan(220);
  expect([answer.results.map((r) => r.id), answer.pending, answer.failed, answer.searchId]).toEqual([["fast:1"], ["slow"], [], "a"]);
  await after(450);
  expect(sent.map(([topic, data]) => [topic, data.searchId, data.query, data.items.map((i) => i.id), Boolean(data.done)])).toEqual([
    ["omnisearch:stream", "a", "Files", ["slow:1"], false], ["omnisearch:stream", "a", "Files", [], true]]);
  expect(everybody).toEqual([]);
});

test("a source that takes 3 s is given up after 2 s and named; what it finds then is not sent", async () => {
  let stopped = null;
  const slow = provider("slow", 3000), ask = slow.search;
  slow.search = (_q, _context, signal) => { stopped = signal; return ask(); };
  const { rpc, sent } = search(provider("fast", 1), slow);
  const started = performance.now();
  expect((await rpc.query({ query: "Files" })).pending).toEqual(["slow"]);
  while (!sent.length && performance.now() - started < 2600) await after(20);
  expect(performance.now() - started).toBeLessThan(2400);
  expect([sent[0]?.[1].done, sent[0]?.[1].skipped, stopped?.aborted]).toEqual([true, ["slow"], true]);
  await after(1100);
  expect(sent).toHaveLength(1);
}, 8000);

test("a new search of a page stops the one before, which sends nothing more; another page's goes on", async () => {
  const stopped = [], slow = provider("slow", 300), ask = slow.search;
  slow.search = (q, _context, signal) => { signal.addEventListener("abort", () => stopped.push(q)); return ask(); };
  const { rpc, sent, service } = search(provider("fast", 1), slow);
  const other = [], elsewhere = service.query({ query: "Other", page: "two", onLate: (late) => other.push(late) });
  const first = rpc.query({ query: "Fil", searchId: "a" });
  await after(20);
  const second = rpc.query({ query: "Files", searchId: "b" });
  const replaced = await first;
  expect([replaced.pending, replaced.failed]).toEqual([[], ["slow"]]); // what was not searched is named, never "nothing"
  expect(stopped).toEqual(["Fil"]);
  expect((await second).pending).toEqual(["slow"]);
  await rpc.query({ query: "" }); // the words were deleted: that ends it too
  expect(stopped).toEqual(["Fil", "Files"]);
  expect((await elsewhere).pending).toEqual(["slow"]);
  await after(350);
  expect(sent).toEqual([]);
  expect(other.map((late) => late.items.length)).toEqual([1, 0]);
  expect(service._rounds.size).toBe(0);
});

test("of two searches of a page at the same moment, the older one is stopped although neither had begun", async () => {
  const stopped = [], slow = provider("slow", 300), ask = slow.search;
  slow.search = (q, _context, signal) => { signal.addEventListener("abort", () => stopped.push(q)); return ask(); };
  const { rpc, sent, service } = search(provider("fast", 1), slow);
  const [first, second] = await Promise.all([rpc.query({ query: "Fil", searchId: "a" }), rpc.query({ query: "Files", searchId: "b" })]);
  expect([first.pending, second.pending, stopped]).toEqual([[], ["slow"], ["Fil"]]);
  await after(350);
  expect([...new Set(sent.map(([, late]) => late.searchId))]).toEqual(["b"]);
  expect(service._rounds.size).toBe(0);
});

test("a source that fails is named, in the answer or at the end", async () => {
  const { rpc, sent } = search(provider("fast", 1), broken());
  const answer = await rpc.query({ query: "Files" });
  expect([answer.results.length, answer.pending, answer.failed]).toEqual([1, [], ["broken"]]);
  expect(sent).toEqual([]);
  const late = search({ ...broken("later"), search: async () => { await after(200); throw new Error("x"); } });
  expect((await late.rpc.query({ query: "Files" })).failed).toEqual([]);
  await after(200);
  expect(late.sent.map(([, data]) => [data.done, data.failed])).toEqual([[true, ["later"]]]);
});

test("a read that fails is a failure of the source, not an empty list that is kept", async () => {
  let works = false;
  const store = { changes: 1, listComponents: async () => { if (!works) throw new Error("locked"); return [{ id: "1", name: "testvm", runtimeType: "incus-vm" }]; }, listEnvironments: async () => [] };
  const machines = new MachinesSearchProvider({ getService: async (name) => (name.endsWith("MachinesService") ? { componentManager: { metadataStore: store } } : null) });
  await expect(machines.search("testvm")).rejects.toThrow("locked");
  works = true;
  expect((await machines.search("testvm")).map((r) => r.title)).toEqual(["testvm"]);
});

test("the end is said with the answer when every source was quick", async () => {
  const { rpc, sent } = search(provider("fast", 1), provider("other", 20));
  const answer = await rpc.query({ query: "Files" });
  expect([answer.results.length, answer.pending]).toEqual([2, []]);
  await after(60);
  expect(sent).toEqual([]);
});

test("apps are always in the first answer, also while the system's clock service has to start", async () => {
  // Every search asked for the person's language, and with it for the clock settings of a service that ends when idle.
  const config = Object.create(OSConfigurationService.prototype);
  let started = 0;
  const appServer = { getService: async (name) => ({
    OSConfigurationService: { getSettings: (_name, _user, options) => config.withSystemTimeSettings({ language: "en", formats: "x" }, { language: "en" }, options?.systemTime) },
    SystemBusSettingsService: { getTimeSettings: async () => { started++; await after(400); return { timezone: "UTC" }; } },
    DesktopAppRegistryService: { getApps: async () => [{ id: "org.appmage.Machines", name: "Machines" }] },
  })[name] || null };
  Object.defineProperty(config, "appServer", { value: appServer }); Object.defineProperty(config, "log", { value: log });
  const { rpc } = search(new AppsSearchProvider(appServer), provider("slow", 3000));
  expect((await rpc.query({ query: "Machines" })).results.map((r) => r.title)).toEqual(["Machines"]);
  expect(started).toBe(0);
  expect((await config.withSystemTimeSettings({ language: "en", formats: "x" }, { language: "en" })).timezone).toBe("UTC");
});

test("the answer waits for a source that is in memory, even when it is held up", async () => {
  const { rpc } = search(provider("apps", 300, { constructor: { inMemory: true } }), provider("fast", 1));
  expect((await rpc.query({ query: "Files" })).results.map((r) => r.id).sort()).toEqual(["apps:1", "fast:1"]);
});

test("a changed language and changed search settings apply to the next search", async () => {
  let language = "en", saved = null;
  const appServer = { getService: async (name) => (name === "OSConfigurationService" ? { getSettings: async (group) => (group === "locale" ? { language } : {}), onSettingsSaved: (fn) => { saved = fn; return () => { saved = null; }; } } : null) };
  const service = new OmniSearchService(appServer);
  await service.initialize();
  const any = service.registry.getProvider("apps");
  expect((await any.language()).t.language).toBe("en");
  language = "es"; saved("locale", { language });
  for (const end = performance.now() + 3000; performance.now() < end && (await any.language()).t.language !== "es";) await after(10);
  expect((await any.language()).t.language).toBe("es");
  saved("omnisearch", { maxResults: 7 });
  expect(service.maxResults()).toBe(7);
  await service.destroy();
  expect(saved).toBe(null);
});

test("the Assistant's find gets the late answers too, and is told which source did not answer", async () => {
  const { service } = search(provider("fast", 1), provider("slow", 700));
  expect((await service.searchOwn("thing")).items.map((i) => i.id).sort()).toEqual(["fast", "slow"]);
  const failing = search(broken()).service;
  expect(await failing.searchOwn("thing")).toEqual({ items: [], skipped: ["broken"] });
  const registry = createCommandRegistry({ catalogue: { load: async () => {}, find: () => ({ entries: [], guides: [] }), get: () => null, line: String } });
  registry.ownSearch = failing.searchOwn.bind(failing);
  const { result } = await registry.resolve({ cmd: "find thing --kind vm" });
  expect(result.notSearched).toEqual(["broken"]);
  expect(result.text).not.toMatch(/Nothing matches/u);
  expect(result.text).toMatch(/broken/u);
});

test("[Named here] says which sources did not answer, and those words are no name of the person's", async () => {
  const { service } = search(provider("fast", 1), provider("slow", 900));
  const line = (it) => AIAgentService.prototype._namedThings.call({ appServer: { getService: async () => it }, log }, "stop thing");
  expect(await line(service)).toMatch(/^\[Named here\] fast.*\n\[Not searched yet\] slow:/su);
  expect(await line(search(broken()).service)).toMatch(/^\[Not searched yet\] broken:/u);
  expect(await line(search(provider("fast", 1, { search: async () => [] })).service)).toBe("");
});

test("the order is the same whether a source was in time or late", async () => {
  // The app has exactly the typed name; the late file has the higher plain score.
  const source = (id, priority, item, waitMs) => ({ id, priority, search: async () => { await after(waitMs); return [{ id: `${id}:1`, providerId: id, ...item }]; } });
  const order = async (lateMs) => {
    const { rpc, sent } = search(source("apps", 10, { title: "Files", score: 640 }, 1), source("clipboard", 60, { title: "a path", score: 420 }, 1), source("files", 40, { title: "files.txt", score: 950 }, lateMs));
    const { results } = await rpc.query({ query: "Files" });
    if (lateMs) await after(lateMs);
    return [...results, ...sent.flatMap(([, data]) => data.items)].sort((a, b) => b.rank - a.rank).map((r) => r.id);
  };
  expect(await order(0)).toEqual(["apps:1", "files:1", "clipboard:1"]);
  expect(await order(250)).toEqual(await order(0));
});

test("no source hides a failed read, and one that answers from memory reads no file and starts nothing", async () => {
  const folder = new URL("../src/server/search/providers/", import.meta.url);
  const wrong = [];
  for (const name of (await readdir(folder)).filter((file) => file.endsWith(".js"))) {
    const source = await readFile(new URL(name, folder), "utf8");
    source.split("\n").forEach((line, n) => {
      if (/\.catch\(\(\) => (?:\[\]|null|\(\{\}\))\)/u.test(line) && !/getService\(|\.stat\(|\/\/ partial: /u.test(line)) wrong.push(`${name}:${n + 1} a failed read looks like an empty one: throw, or say "// partial: <reason>"`);
    });
    const search = source.slice(source.indexOf("search(query"), source.indexOf("async execute("));
    if (/static inMemory = true/u.test(source) && /node:(?:fs|child_process)|getSettings\(|execCommand\(|fetch\(/u.test(search + source.slice(0, source.indexOf("export class")).replace(/import \{ execCommand \}.*/u, ""))) wrong.push(`${name}: inMemory, but it reads or starts something`);
  }
  expect(wrong).toEqual([]);
});

test("files: only an index turned off in Settings has nothing; one that doesn't answer or is still being built is told", async () => {
  const files = (index) => new FileIndexSearchProvider({ getService: async (name) => (name === "FileIndexService" ? index : null) });
  const index = (reply, enabled = true) => ({ search: async () => reply, settings: async () => ({ enabled }), home: async () => "/home/u" });
  expect(await files(index(null, false)).search("report")).toEqual([]);
  for (const context of [{}, { mention: true }]) {
    await expect(files(index(null)).search("send report.pdf now", context)).rejects.toThrow();
    await expect(files(null).search("send report.pdf now", context)).rejects.toThrow();
  }
  let told = 0;
  const found = await files(index({ ok: true, building: true, results: [{ path: "/home/u/report.pdf", name: "report.pdf", kind: "file", match: "exact" }, { path: "/home/u/report.desktop", name: "report.desktop", kind: "file" }] })).search("report", { incomplete: () => told++ });
  expect([told, found.map((r) => r.opens !== false)]).toEqual([1, [true, false]]);
});

test("the clipboard history: an answer that isn't ok is a failure and is not kept", async () => {
  let reply = { ok: false, code: "HISTORY_UNAVAILABLE" };
  const clipboard = new ClipboardSearchProvider({ getService: async () => ({ history: async () => reply }) });
  await expect(clipboard.search("invoice")).rejects.toThrow();
  reply = { ok: true, items: [{ id: "1", kind: "text", preview: "invoice 7" }] };
  expect(await clipboard.search("invoice")).toHaveLength(1);
});

test("a history in which nothing was ever stored is empty, not broken", async () => {
  const history = (stderr) => ClipboardService.prototype.history.call({ runner: async () => ({ code: 1, stdout: Buffer.alloc(0), stderr }), historyDb: () => [], env: () => ({}) });
  expect((await history("opening db: please store something first")).ok).toBe(true);
  expect((await history("database is locked")).ok).toBe(false);
});

test("projects: a list with a gap is used, told, and not kept", async () => {
  let works = false;
  const projects = { changeCount: 1, listWorkspaces: async () => ({ projects: [{ id: "home", title: "Home" }] }), listDocuments: async () => [], listMilestones: async () => [],
    store: { listTasks: async () => { if (!works) throw new Error("damaged"); return [{ path: "/t", metadata: { id: "t", title: "Home repair" } }]; } } };
  const provider = new ProjectsSearchProvider({ getService: async () => projects });
  const { service } = search(provider);
  const names = async () => { const { items, skipped } = await service.searchOwn("home"); return [items.map((i) => i.id).sort(), skipped]; };
  expect(await names()).toEqual([["home"], ["projects"]]);
  works = true;
  expect(await names()).toEqual([["home", "t"], []]);
});
