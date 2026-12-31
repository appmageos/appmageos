// "find" names the person's own things (through the launcher's search) and the base
// prompt lists the agent guide topics from the installed manifest.
import test from "node:test";
import assert from "node:assert/strict";
import { createCommandRegistry } from "../src/server/ai/commands/index.js";
import { OmniSearchProvider } from "../src/server/search/OmniSearchProvider.js";
import { ProjectsSearchProvider } from "../src/server/search/providers/ProjectsSearchProvider.js";
import { StudioSearchProvider } from "../src/server/search/providers/StudioSearchProvider.js";
import { ExperiencesSearchProvider } from "../src/server/search/providers/ExperiencesSearchProvider.js";
import { MachinesSearchProvider } from "../src/server/search/providers/MachinesSearchProvider.js";
import OmniSearchService from "../src/server/services/OmniSearchService.js";
import { buildAgentPrompt, guidesSection } from "../src/server/ai/prompts/AgentPrompts.js";

const catalogue = { load: async () => {}, find: () => ({ entries: [{ id: "rpc:MachinesComponentRpc.start" }], guides: [] }), line: (e) => `${e.id} -- start a machine`,
  get: (id) => (id.startsWith("rpc:ProjectsRpc.") ? { id } : null) };

function server(services) {
  return { getService: async (name) => services[name] ?? null };
}

test("find puts the person's things first, with their ids, then what can be done", async () => {
  const registry = createCommandRegistry({ catalogue });
  registry.ownSearch = async (query, options) => {
    assert.equal(query, "testvm");
    return { items: [{ title: "testvm", kind: "vm", app: "org.appmage.Machines", id: "fd73", note: "Virtual Machine • Running" }], skipped: ["files"] };
  };
  const { result } = await registry.resolve({ cmd: "find testvm" });
  assert.match(result.text, /^Your things:\n- testvm: vm in org\.appmage\.Machines, id fd73 \(Virtual Machine • Running\)\nAlso:\nrpc:MachinesComponentRpc\.start/u);
  assert.deepEqual(result.notSearched, ["files"]);
});

test("a task's line names its project, so task commands get both ids", async () => {
  const registry = createCommandRegistry({ catalogue });
  registry.ownSearch = async () => ({ items: [{ title: "Order the tiles", kind: "task", app: "Projects", id: "order-tiles", project: "kitchen", status: "backlog" }], skipped: [] });
  const { result } = await registry.resolve({ cmd: "find tiles --kind task" });
  assert.match(result.text, /- Order the tiles: task in Projects, project kitchen, id order-tiles, backlog/u);
});

test("find shows what acts on each kind of thing, once, with entries missing from the catalogue left out", async () => {
  const registry = createCommandRegistry({ catalogue });
  registry.ownSearch = async () => ({ items: [
    { title: "Call the plumber", kind: "task", app: "Projects", id: "plumber", project: "default", actions: ["rpc:ProjectsRpc.taskMove", "rpc:Gone.x"] },
    { title: "Plumbing notes", kind: "task", app: "Projects", id: "notes", project: "default", actions: ["rpc:ProjectsRpc.taskMove", "rpc:Gone.x"] },
  ], skipped: [] });
  const { result } = await registry.resolve({ cmd: "find plumb" });
  assert.equal(result.text.match(/For a task:/gu).length, 1);
  assert.match(result.text, /For a task:\n  rpc:ProjectsRpc\.taskMove -- start a machine\nAlso:/u);
  assert.doesNotMatch(result.text, /Gone/u);
});

test("find --kind searches only that kind of thing", async () => {
  const registry = createCommandRegistry({ catalogue });
  let seen;
  registry.ownSearch = async (query, options) => { seen = { query, ...options }; return { items: [], skipped: [] }; };
  const { result } = await registry.resolve({ cmd: "find plumber --kind task" });
  assert.deepEqual(seen, { query: "plumber", kind: "task", limit: 5, threadId: null });
  assert.match(result.text, /Nothing matches "plumber"/u);
});

test("name words drop kind words; every name word must be in the title", () => {
  const words = OmniSearchProvider.nameWords("the plumber task", ["task"]);
  assert.deepEqual(words, ["plumber"]);
  assert.equal(OmniSearchProvider.nameScore(words, "Call the plumber about the leak"), 350);
  assert.equal(OmniSearchProvider.nameScore(["plumber", "roof"], "Call the plumber"), 0);
});

test("Projects, Studio and Experience providers name their things with the id their commands take", async () => {
  const projects = new ProjectsSearchProvider(server({ ProjectWorkspaceService: {
    listWorkspaces: async () => ({ activeProject: "default", projects: [{ id: "default", title: "Default Project" }, { id: "kitchen", title: "Kitchen renovation" }] }),
    store: { listTasks: async (id) => id === "default"
      ? [{ path: "/p/tasks/corpus-plumber.md", metadata: { id: "corpus-plumber", title: "Call the plumber about the leak", status: "in-progress" } }]
      : [{ path: "/k/tasks/tiles.md", metadata: { id: "order-tiles", title: "Order the tiles", status: "backlog" } }] },
    listDocuments: async (id) => id === "default" ? [{ path: "/p/docs/wifi.md", metadata: { id: "guest-wifi", title: "Guest wifi" } }] : [],
    listMilestones: async (id) => id === "kitchen" ? [{ path: "/k/m.md", metadata: { id: "done-by-may", title: "Kitchen finished by May", status: "active" } }] : [],
  } }));
  const [task] = await projects.search("the plumber task");
  assert.deepEqual(task.ref, { kind: "task", app: "Projects", id: "corpus-plumber", project: "default", projectTitle: "Default Project", status: "in-progress" });
  assert.equal((await projects.search("guest wifi document"))[0].ref.id, "guest-wifi");
  assert.deepEqual((await projects.search("tiles")).map((r) => [r.ref.kind, r.ref.id, r.ref.project]), [["task", "order-tiles", "kitchen"]], "tasks in other projects too");
  const kitchen = (await projects.search("kitchen project")).map((r) => [r.ref.kind, r.ref.id]);
  assert.deepEqual(kitchen.sort(), [["milestone", "done-by-may"], ["project", "kitchen"]]);

  const studio = new StudioSearchProvider(server({ "org.appmage.Studio::StudioService": { libraryList: async () => [{ id: "launch-video", title: "Launch video", renders: 2 }] } }));
  assert.deepEqual((await studio.search("launch video")).map((r) => r.ref), [{ kind: "video", app: "org.appmage.Studio", id: "launch-video" }]);

  const experiences = new ExperiencesSearchProvider(server({ ExperienceRuntimeService: { ensureDefaultProject: async () => ({ path: "/nonexistent" }), listEntryPoints: async () => [{ id: "solar-system", title: "Solar System" }, { id: "atom", title: "Atom Model" }] } }));
  assert.deepEqual((await experiences.search("show me the solar system")).map((r) => r.ref.id), ["solar-system"]);
});

test("searchOwn asks only own-thing providers and leaves a slow one out", async () => {
  const fast = new MachinesSearchProvider(server({ "org.appmage.Machines::MachinesService": {
    componentManager: { metadataStore: { changes: 0, listComponents: async () => [{ id: "fd73", name: "testvm", runtimeType: "incus-vm" }], listEnvironments: async () => [] } } } }));
  class Slow extends OmniSearchProvider { static id = "slow"; static holds = { none: "a machine of the test" }; static ownThings = true; search() { return new Promise(() => {}); } }
  class Calc extends OmniSearchProvider { static id = "calc"; async search() { return [this.createResult({ id: "x", title: "testvm = 0" })]; } }
  const providers = [fast, new Slow(server({})), new Calc(server({}))];
  const service = Object.create(OmniSearchService.prototype);
  service.registry = { getActiveProviders: () => providers, getProvider: (id) => providers.find((p) => p.id === id) };
  const found = await service.searchOwn("testvm", { timeoutMs: 100 });
  assert.deepEqual(found.items.map((i) => [i.title, i.kind, i.id]), [["testvm", "vm", "fd73"]]);
  assert.deepEqual(found.skipped, ["slow"]);
});

test("the base prompt lists every agent guide topic it is given, one line each", () => {
  const guides = [{ id: "agent.studio", route: "Make videos" }, { id: "agent.projects", route: "Tasks and documents" }];
  assert.equal(guidesSection(guides), "## Agent guides (docs show <id>; each links its apps' own guides)\nHow something works here, what is allowed or what comes first: open the guide and answer from it, not from memory.\n- agent.studio: Make videos\n- agent.projects: Tasks and documents");
  const prompt = buildAgentPrompt({ profile: { id: "text", grants: ["*"] }, commands: createCommandRegistry({}), user: null, guides });
  assert.match(prompt, /- agent\.projects: Tasks and documents/u);
  assert.equal(guidesSection([]), "");
});

test("mention mode: a message that says a thing's name finds it; short or partial names do not", async () => {
  const words = OmniSearchProvider.nameWords("please stop testvm now");
  assert.equal(OmniSearchProvider.nameScore(words, "testvm", { mention: true }), 400);
  assert.equal(OmniSearchProvider.nameScore(OmniSearchProvider.nameWords("show me the solar system"), "solar system", { mention: true }), 400);
  assert.equal(OmniSearchProvider.nameScore(OmniSearchProvider.nameWords("stop the vm"), "vm", { mention: true }), 0, "too short to be a name");
  assert.equal(OmniSearchProvider.nameScore(OmniSearchProvider.nameWords("open the solar panel doc"), "solar system", { mention: true }), 0);
  const machines = new MachinesSearchProvider(server({ "org.appmage.Machines::MachinesService": {
    componentManager: { metadataStore: { listComponents: async () => [{ id: "fd73", name: "testvm", runtimeType: "incus-vm" }, { id: "aa", name: "web", runtimeType: "incus-container" }], listEnvironments: async () => [] } } } }));
  assert.deepEqual((await machines.search("please stop testvm now", { mention: true })).filter((r) => r.ref).map((r) => r.ref.id), ["fd73"]);
});

test("Projects reads its files once, and again only after Projects reports a change", async () => {
  let reads = 0;
  const service = {
    changeCount: 0,
    listWorkspaces: async () => ({ activeProject: "default", projects: [{ id: "default", title: "Default Project" }] }),
    store: { listTasks: async () => { reads += 1; return [{ path: "/t.md", metadata: { id: "t1", title: service.title, status: "backlog" } }]; } },
    listDocuments: async () => [], listMilestones: async () => [],
    title: "Call the plumber",
  };
  const projects = new ProjectsSearchProvider(server({ ProjectWorkspaceService: service }));
  for (let i = 0; i < 20; i += 1) assert.equal((await projects.search("plumber")).length, 1);
  assert.equal(reads, 1, "20 searches, one read");
  service.title = "Call the electrician";
  assert.equal((await projects.search("electrician")).length, 0, "unchanged until Projects reports a change");
  service.changeCount += 1;
  assert.equal((await projects.search("electrician")).length, 1);
  assert.equal(reads, 2);
});

test("Studio rebuilds its title list only when Studio reports a write", async () => {
  let reads = 0;
  const studio = { libraryRoot: "/nonexistent", libraryChanges: 0, title: "Launch video",
    libraryList: async () => { reads += 1; return [{ id: "launch", title: studio.title, renders: 0 }]; } };
  const provider = new StudioSearchProvider(server({ "org.appmage.Studio::StudioService": studio }));
  for (let i = 0; i < 10; i += 1) await provider.search("launch");
  assert.equal(reads, 1);
  studio.title = "Release video";
  studio.libraryChanges += 1;
  assert.equal((await provider.search("release")).length, 1);
  assert.equal(reads, 2);
});

test("Machines names come from the saved list, read again only after Machines writes; engines are never asked", async () => {
  let reads = 0;
  const store = { changes: 0, listComponents: async () => { reads += 1; return [{ id: "fd73", name: "testvm", runtimeType: "incus-vm" }]; }, listEnvironments: async () => [] };
  const engines = { listComponents: async () => { throw new Error("live engine query from a search"); } };
  const machines = new MachinesSearchProvider(server({ "org.appmage.Machines::MachinesService": { componentManager: { ...engines, metadataStore: store } } }));
  for (let i = 0; i < 10; i += 1) assert.equal((await machines.search("testvm")).filter((r) => r.ref).length, 1);
  assert.equal(reads, 1);
  store.changes += 1;
  await machines.search("testvm");
  assert.equal(reads, 2);
});

// 2026-12-10 test laptop s05 rehearsal: "Write a one page summary of the launch notes as a Word document"
// had no [Named here] line: the message lost "the" and "notes" (a Projects kind word) before the
// name "Launch notes" was looked for in it, so the turn made a .docx and searched Files ten times.
test("mention mode: a name holding a kind word or a small word is found in the message as said", async () => {
  const said = "Hey, App Mage. Write a one page summary of the launch notes as a Word document and open it.";
  const projects = new ProjectsSearchProvider(server({ ProjectWorkspaceService: {
    listWorkspaces: async () => ({ activeProject: "default", projects: [{ id: "default", title: "Default Project" }] }),
    store: { listTasks: async () => [] },
    listDocuments: async () => [{ path: "/p/docs/launch-notes.md", metadata: { id: "launch-notes", title: "Launch notes" } }],
    listMilestones: async () => [],
  } }));
  const studio = new StudioSearchProvider(server({ "org.appmage.Studio::StudioService": { libraryList: async () => [{ id: "launch-video", title: "Launch video", renders: 1 }] } }));
  const providers = [projects, studio];
  const service = Object.create(OmniSearchService.prototype);
  service.registry = { getActiveProviders: () => providers, getProvider: (id) => providers.find((p) => p.id === id) };
  const { items } = await service.searchOwn(said, { limit: 2, timeoutMs: 300, mention: true });
  assert.deepEqual(items.map((i) => [i.kind, i.app, i.id, i.project]), [["document", "Projects", "launch-notes", "default"]]);
  assert.ok(items[0].actions.includes("rpc:ProjectsRpc.documentRead"), "the line says what reads it");
  assert.deepEqual((await studio.search("make the launch video shorter", { mention: true })).map((r) => r.ref.id), ["launch-video"]);
  assert.deepEqual((await service.searchOwn("open the war of the worlds notes", { mention: true })).items, [], "a name not said whole is not found");
  // A search typed in the launcher still drops kind words: "launch notes" finds it by "launch".
  assert.deepEqual((await projects.search("the launch notes")).map((r) => r.ref.id), ["launch-notes"]);
});

test("Box search uses the provider icon and opens its own settings without starting the guest", async () => {
  const store = { changes: 0, listComponents: async () => [{ id: "abc", name: "android", box: { profile: "android" } }], listEnvironments: async () => [] };
  const registry = { launchApp: (id, options) => ({ id, ...options }) };
  const provider = new MachinesSearchProvider(server({
    "org.appmage.Machines::MachinesService": { componentManager: { metadataStore: store }, boxManager: { icon: () => "android2" } },
    DesktopAppRegistryService: registry
  }));
  const [result] = await provider.search("android");
  assert.equal(result.ref.kind, "box");
  assert.equal(result.icon, "bi bi-android2");
  assert.equal(result.actions[0].id, "open-box");
  assert.deepEqual(await provider.execute(result), { id: "org.appmage.Machines", tab: "boxes/abc" });
});

test("find and named hints distinguish available packages from owned items and preserve the provider", async () => {
  const { namedLine } = await import("../src/server/ai/commands/CommandRegistry.js");
  const { CatalogSearchProvider } = await import("../src/server/search/providers/CatalogSearchProvider.js");
  const { catalogHints, CatalogHints } = await import("../src/server/services/app-center/CatalogHints.js");
  const host = server({});
  const index = new CatalogHints({ id: "ubuntu", name: "Ubuntu", icon: "ubuntu", runtimeType: "ubuntu" }, { expires: Date.now() + 60000 });
  index.allowed = () => true;
  await index.build(["galculator"], () => true);
  catalogHints(host).set("ubuntu", index);
  const provider = new CatalogSearchProvider(host);
  const search = new OmniSearchService(host);
  search.registry = { getActiveProviders: () => [provider], getProvider: () => provider };
  const hint = await search.searchOwn("install galculator", { mention: true });
  assert.match(namedLine(hint.items[0]), /id galculator, available from ubuntu .*AppCenterRpc.getAppDetails/u);
  const registry = createCommandRegistry({ catalogue });
  registry.ownSearch = search.searchOwn.bind(search);
  const { result } = await registry.resolve({ cmd: "find galculator --kind package" });
  assert.match(result.text, /^Available:\n- galculator: package .*available from ubuntu/u);
  assert.doesNotMatch(result.text, /Your things/u);
  const { default: AIAgentService } = await import("../src/server/services/AIAgentService.js");
  const assistant = { appServer: server({ OmniSearchService: search }) };
  const named = () => AIAgentService.prototype._namedThings.call(assistant, "install galculator");
  assert.match(await named(), /\[Named here\] galculator: package .*id galculator, available from ubuntu .*AppCenterRpc.getAppDetails/u);
  catalogHints(host).delete("ubuntu");
  assert.equal(await named(), "");
  const after = await registry.resolve({ cmd: "find galculator --kind package" });
  assert.doesNotMatch(after.result.text, /available from ubuntu/u);
});

test("find and named hints report a host-installed collision as installed here, never as a Box install", async () => {
  // Test VM, 2026-12-15: the host publishes cups (Manage Printing, hidden from the launcher) and Ubuntu
  // offers cups. The hint dropped the claimed name without a word and also missed "galculator." at a sentence end,
  // so the Assistant planned a Box install of cups and called it not installed.
  const { namedLine } = await import("../src/server/ai/commands/CommandRegistry.js");
  const { CatalogSearchProvider } = await import("../src/server/search/providers/CatalogSearchProvider.js");
  const { catalogHints, CatalogHints } = await import("../src/server/services/app-center/CatalogHints.js");
  const registryApps = [{ id: "cups", name: "Manage Printing", launchMode: "native", visible: false },
    { id: "gnome-mines", name: "Mines", launchMode: "provider", provider: "arch" }];
  const host = server({ DesktopAppRegistryService: { getApps: async () => registryApps } });
  const sessions = catalogHints(host);
  sessions.published = new Set(registryApps.map((app) => app.id));
  const index = new CatalogHints({ id: "ubuntu", name: "Ubuntu", icon: "ubuntu", runtimeType: "ubuntu" }, { expires: Date.now() + 60000 }, sessions);
  index.allowed = () => true;
  await index.build(["cups", "galculator", "gnome-mines"], () => true);
  sessions.set("ubuntu", index);
  const provider = new CatalogSearchProvider(host);
  const search = new OmniSearchService(host);
  search.registry = { getActiveProviders: () => [provider], getProvider: () => provider };

  // The launcher's own search keeps host precedence and shows no hidden host entry.
  assert.deepEqual(provider.search("cups"), []);

  const hint = await search.searchOwn("I want to install cups and galculator.", { mention: true });
  const lines = hint.items.map(namedLine);
  assert.ok(lines.some((l) => /^Manage Printing: app .*id cups, installed on this computer, not from ubuntu/u.test(l)), lines.join("\n"));
  assert.ok(lines.some((l) => /^galculator: package .*id galculator, available from ubuntu/u.test(l)), lines.join("\n"));

  const registry = createCommandRegistry({ catalogue });
  registry.ownSearch = search.searchOwn.bind(search);
  const { result } = await registry.resolve({ cmd: "find cups" });
  assert.match(result.text, /^Your things:\n- Manage Printing: app .*id cups, installed on this computer, not from ubuntu/u);
  assert.doesNotMatch(result.text, /available from ubuntu/u);
  const mines = await registry.resolve({ cmd: "find gnome-mines" });
  assert.match(mines.result.text, /- Mines: app .*id gnome-mines, installed from arch, not from ubuntu/u);
  sessions.delete("ubuntu");
  sessions.published = new Set();
});
