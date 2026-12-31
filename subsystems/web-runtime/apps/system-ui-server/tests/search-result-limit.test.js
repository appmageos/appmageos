// Settings > Launcher & Search > Maximum Search Results decides how many results a search gives. It used to do nothing.
import test from "node:test";
import assert from "node:assert/strict";
import OmniSearchService from "../src/server/services/OmniSearchService.js";

test("a search gives as many results as chosen, and a caller's own number wins", async () => {
  const provider = { id: "x", constructor: {}, search: async () => Array.from({ length: 60 }, (_v, i) => ({ id: `x:${i}`, title: `note ${i}`, score: 1, category: "X" })) };
  const it = Object.create(OmniSearchService.prototype);
  Object.assign(it, { registry: { config: {}, getActiveProviders: () => [provider], getProvider: () => provider }, appServer: {} });
  const count = async (config, more = {}) => { it.registry.config = config; return (await it.query({ query: "note", ...more })).results.length; };
  assert.equal(await count({ maxResults: 30 }), 30);
  assert.equal(await count({ general: { maxResults: 10 } }), 10);
  assert.equal(await count({}), 20);
  assert.equal(await count({ maxResults: -5 }), 20);
  assert.equal(await count({ maxResults: 30 }, { limit: 5 }), 5);
});

test("night light is on again after the next login, and its tile shows whether it really runs", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../src/server/rpc/SystemRpc.js", import.meta.url), "utf8");
  const picture = await readFile(new URL("../src/server/helpers/monitor-picture.js", import.meta.url), "utf8");
  assert.match(picture, /await systemctl\("enable"\)/u);
  assert.match(picture, /"--user", "disable", "--now", NIGHT_LIGHT/u);
  assert.match(source, /let nightLight = String\(nlActive\)\.trim\(\) === "active"/u);
});
