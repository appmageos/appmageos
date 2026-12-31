// The search of everything also finds what the person copied. A conversation of the Assistant's that was not asked for it
// gets it neither from the search nor from "find", and hears what was left out (PrivateSearch.js).
import test from "node:test";
import assert from "node:assert/strict";
import OmniSearchService from "../src/server/services/OmniSearchService.js";
import { OmniSearchProvider } from "../src/server/search/OmniSearchProvider.js";
import { OmniSearchRegistry } from "../src/server/search/OmniSearchRegistry.js";
import { holdsProblem, kindsOfProvider } from "../src/server/ai/permissions/PrivateSearch.js";
import { PRIVATE_KINDS } from "../src/server/ai/permissions/PrivateReads.js";
import { AddressTrail } from "../src/server/ai/permissions/Destinations.js";
import { elevationNeeds } from "../src/server/helpers/elevation-needs.js";
import { createCommandRegistry } from "../src/server/ai/commands/index.js";

import { OsAppLauncher } from "../../desktop-shell/src/client/components/overlays/OsAppLauncher.js";
import { reportedResults } from "../../desktop-shell/src/client/ReportedResults.js";

const COPIED = "the garden code is 4711";
async function setUp({ extra = [] } = {}) {
  const trails = new Map();
  let reads = 0;
  const appServer = { getService: async (name) => ({
    ClipboardService: { history: async () => { reads += 1; return { ok: true, items: [{ id: "1", kind: "text", preview: COPIED }] }; } },
    AIAgentService: { trailOf: (id) => trails.get(id) ?? null },
    OSConfigurationService: { getSettings: async () => ({ providers: {} }) },
  })[name] ?? null };
  const service = new OmniSearchService(appServer);
  await service.initialize();
  for (const Provider of extra) service.registry.providers.set(Provider.id, new Provider(appServer));
  const trail = (id, words, page = true) => { const one = new AddressTrail(); one.person(words); if (page) { one.read(); one.heardFrom("example.com"); } trails.set(id, one); };
  return { service, trail, reads: () => reads };
}
const as = (threadId, fn) => elevationNeeds.run({ missing: null, threadId }, fn);
const found = (answer) => JSON.stringify(answer).includes("4711");

test("after a web page the search leaves out what was copied and says so, never whether something matched", async () => {
  const { service, trail, reads } = await setUp();
  trail("t", "summarize www.example.com");
  for (const query of ["garden", "clipboard", "nothing like it"]) {
    const answer = await as("t", () => service.query({ query, category: query === "clipboard" ? "clipboard" : "All" }));
    assert.equal(found(answer), false, query);
    assert.deepEqual(answer.leftOut, ["clipboard"]);
    assert.match(answer.note, /did not ask/u);
  }
  assert.equal(reads(), 0, "it was not even read");
  assert.equal(found(await service.query({ query: "garden", context: { actor: "assistant" } })), false, "a conversation that is not known gets nothing private");
});

test("asked for, or with nothing of others in the conversation, it is found; the person's own search is as before", async () => {
  const { service, trail } = await setUp();
  trail("asked", "find the garden code in my clipboard history");
  trail("clean", "where is the garden code", false);
  for (const id of ["asked", "clean"]) {
    const answer = await as(id, () => service.query({ query: "garden" }));
    assert.deepEqual([found(answer), answer.leftOut], [true, undefined], id);
  }
  const own = await service.query({ query: "garden", context: { socketId: "s1" } });
  assert.deepEqual([found(own), own.leftOut], [true, undefined]);
});

test("find and the things named in a message follow the same rule", async () => {
  class Mails extends OmniSearchProvider { static id = "mails"; static holds = ["mail"]; static ownThings = true; async search() { return [this.createResult({ id: "1", title: COPIED, ref: { kind: "mail", app: "org.appmage.Mail", id: "1" } })]; } }
  const { service, trail } = await setUp({ extra: [Mails] });
  trail("t", "summarize www.example.com");
  trail("asked", "find the mail about the garden");
  const registry = createCommandRegistry();
  registry.catalogue = { load: async () => {}, find: () => ({ entries: [], guides: [] }), get: () => null, line: () => "" };
  registry.ownSearch = service.searchOwn.bind(service);
  const find = async (threadId) => (await registry.resolve({ cmd: "find garden" }, { threadId })).result;
  const left = await find("t");
  assert.equal(found(left), false);
  assert.deepEqual(left.leftOut, ["mail"]);
  assert.equal(found(await find(null)), false);
  assert.equal(found(await find("asked")), true);
  assert.equal(found(await service.searchOwn("garden", { mention: true, threadId: "t" })), false);
});

test("every provider says what its results show; one that does not counts as every kind", async () => {
  const registry = new OmniSearchRegistry({ getService: async () => null });
  await registry.initialize({});
  for (const provider of registry.providers.values()) assert.equal(holdsProblem(provider.constructor.holds), "", provider.id);
  assert.deepEqual(kindsOfProvider(registry.getProvider("clipboard")), ["clipboard"]);
  class Silent extends OmniSearchProvider { static id = "silent"; }
  assert.deepEqual(kindsOfProvider(new Silent({})), PRIVATE_KINDS);
  for (const wrong of [null, [], ["passwords"], {}, { none: "" }]) assert.notEqual(holdsProblem(wrong), "");
});

test("the launcher shows the person what they copied; its state and its search command neither name nor count it", async () => {
  class Tools extends OmniSearchProvider { static id = "tools"; static holds = { none: "names of tools of this computer" }; async search(q) { return q.startsWith("garden") ? [this.createResult({ id: "1", title: "Garden planner" })] : []; } }
  const { service } = await setUp({ extra: [Tools] });
  const launcher = Object.assign(new OsAppLauncher({}), { active: true, _log: { info() {}, warn() {}, error() {} }, root: { isConnected: true, querySelector: () => null, querySelectorAll: () => [] }, apps: [], omniResults: [], omniCategories: [], _searchGeneration: 0, _resultRevision: 0,
    isLauncherReady: () => true, buildCategoryTabs: () => [], showSpinner() {}, hideSpinner() {}, filterAndRenderApps() {}, showResults() {}, sayStatus() {}, t: (text) => text, rpc: (_method, params) => service.query(params) });
  launcher.initializeCapabilities();
  const read = () => launcher.applicationContract.read("desktop.launcher.state").value;
  const search = async (query) => (await launcher.applicationContract.execute("desktop.launcher.search.set", { query })).result;

  // The Assistant sets the search and reads the state; the page asks as the person, so the page has it.
  const matched = await search("garden"), state = read();
  assert.ok(launcher.omniResults.some((item) => item.title.includes("4711")), "the person sees it");
  assert.equal(found([matched, state]), false);
  assert.deepEqual([matched.count, state.totalResults, state.results.map((item) => item.title)], [1, 1, ["Garden planner"]]);
  assert.deepEqual([matched.leftOut, state.leftOut, state.selectedItemId], [["clipboard"], ["clipboard"], null]);

  // Nothing tells a search that matched only what was copied from one that matched nothing.
  const told = async (query) => { const { revision, ...answer } = await search(query), { revision: _r, ...now } = read(); for (const item of now.results) delete item.id; return JSON.stringify([answer, now]).replaceAll(query, "Q"); };
  const only = await told("code is"), shown = launcher.omniResults.length, nothing = await told("no such words");
  assert.equal(shown, launcher.omniResults.length + 1, "the person sees the copy");
  assert.equal(only, nothing);

  // A result that doesn't say what it shows is left out as well.
  launcher.omniResults = [{ id: "x", title: COPIED }];
  assert.deepEqual([read().totalResults, found(read())], [0, false]);
});

test("a copied text that is found late is drawn for the person, and nothing in the state moves", () => {
  const after = (late) => {
    let drawn = 0, told = 0;
    const launcher = Object.assign(new OsAppLauncher({}), { active: true, searchQuery: "garden", omniResults: [{ id: "a", providerId: "p", title: "Garden", private: [] }], omniPrivateKinds: ["clipboard"], selectedItemId: null, _resultRevision: 1, activeCategory: "All", root: null, apps: [],
      isLauncherReady: () => true, buildCategoryTabs: () => [], filterAndRenderApps() { drawn += 1; }, activeActionMenuIndex: -1, selectedIndex: 0 });
    launcher.initializeCapabilities();
    launcher.applicationContract.notify = () => { told += 1; };
    if (late) launcher.addLateResults({ items: [late] });
    return { drawn, told, shown: launcher.omniResults.length, state: launcher.applicationContract.read("desktop.launcher.state").value };
  };
  const quiet = after(null), copied = after({ id: "c", providerId: "p", title: COPIED, private: ["clipboard"] }), open = after({ id: "b", providerId: "p", title: "Garden planner", private: [] });
  assert.deepEqual([copied.drawn, copied.shown, copied.told], [1, 2, 0]);
  assert.deepEqual(copied.state, quiet.state);
  assert.deepEqual([open.drawn, open.told, open.state.revision, open.state.totalResults], [1, 1, 2, 2]);
});

test("a copied text takes no place in a full list, so a program that is told the rest counts the same", async () => {
  class Notes extends OmniSearchProvider { static id = "notes"; static holds = { none: "stand-in of this test" }; async search() { return ["a", "b", "c"].map((id) => this.createResult({ id, title: `note ${id}`, score: 10 })); } }
  const { service } = await setUp({ extra: [Notes] });
  const told = async (query) => reportedResults((await service.query({ query, limit: 2, context: { socketId: "s1" } })).results).filter((item) => item.providerId === "notes").length;
  assert.equal(found(await service.query({ query: "garden", limit: 2, context: { socketId: "s1" } })), true);
  assert.deepEqual([await told("garden"), await told("no such words")], [2, 2]);
});
