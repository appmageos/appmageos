// "Everything is up to date" is said only when every source with something installed could be asked. An unreachable
// catalog used to count as "no updates", so Library and the Assistant called an unchecked computer up to date.
import test from "node:test";
import assert from "node:assert/strict";
import AppCenterService from "../src/server/services/AppCenterService.js";
import { AppProvider } from "../src/server/services/app-center/AppProvider.js";
import { StoreSource } from "../src/server/services/app-center/StoreSource.js";

function center(t, sources, state = "online") {
  const service = Object.create(AppCenterService.prototype);
  Object.defineProperty(service, "log", { value: { warn() {}, info() {}, debug() {}, error() {} } });
  service.appServer = { getService: async () => ({ getConnectivity: async () => ({ state, reason: state }) }) };
  const made = sources.map(({ Base = AppProvider, id, ...own }) => {
    class Source extends Base { static definition = { id, name: `The ${id}`, formatName: id, runtimeType: id }; async available() { return true; } }
    return Object.assign(new Source(service), own);
  });
  Object.defineProperty(service, "providers", { value: { select: () => made } });
  return service;
}
const paint = { id: "paint", name: "Paint", version: "1" };
const down = async () => { throw new Error("getaddrinfo ENOTFOUND os.example"); };

test("a source that fails is named, and what the others found stays", async t => {
  const service = center(t, [
    { id: "a", updates: down, installed: async () => [paint] },
    { id: "b", updates: async () => [{ ...paint, version: "2" }], installed: async () => [paint] }
  ]);
  assert.deepEqual(await service.listUpdates(), { apps: [{ ...paint, version: "2" }], unchecked: [{ provider: "a", name: "The a" }] });
});

test("offline is named as the reason; a source with nothing installed is not mentioned", async t => {
  const service = center(t, [
    { id: "a", updates: down, installed: async () => [paint] },
    { id: "b", updates: down, installed: async () => [] }
  ], "unavailable");
  assert.deepEqual(await service.listUpdates(), { apps: [], unchecked: [{ provider: "a", name: "The a" }], problem: "offline" });
});

test("a catalog that failed or came from a saved copy is not an answer", async t => {
  const failed = Object.assign([], { _providerError: "unreachable" });
  const service = center(t, [
    { id: "a", browse: async () => failed, installed: async () => [paint], async updates() { return this.currentCatalog(); } },
    { id: "b", installed: async () => [paint], async updates() { this.center.noteCatalogFallback({ savedCopy: true, network: false }); return []; } }
  ]);
  const { unchecked, problem } = await service.listUpdates();
  assert.deepEqual(unchecked.map(source => source.provider), ["a", "b"]);
  assert.equal(problem, undefined, "the network is not blamed for a Box that is stopped");
});

test("the Store doesn't turn its failure into an empty list", async t => {
  const store = { search: down, installed: async () => ({ paint: { name: "Paint", version: "1" } }) };
  const service = center(t, [{ Base: StoreSource, id: "store", store: async () => store }]);
  assert.deepEqual((await service.listUpdates()).unchecked, [{ provider: "store", name: "The store" }]);
  store.search = async () => ({ apps: [], savedCopy: true });
  const saved = await service.listUpdates();
  assert.equal(saved.unchecked.length, 1);
  assert.equal(saved.problem, "portal-unreachable");
  store.search = async () => ({ apps: [] });
  assert.deepEqual(await service.listUpdates(), { apps: [], unchecked: [] });
});

test("the catalogue says how many apps match when it does not return them all", async t => {
  const service = center(t, [{ id: "a", browse: async () => [1, 2, 3].map(n => ({ id: `app-${n}`, name: `App ${n}`, provider: "a" })) }]);
  service.loadCurationPolicy = async () => ({});
  service.applyCuration = apps => apps;
  const answer = await service.browse({ limit: 2 });
  assert.deepEqual([answer.apps.length, answer.total], [2, 3]);
});
