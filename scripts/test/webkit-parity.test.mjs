import { test } from "node:test";
import assert from "node:assert/strict";
import { sites, plan, clean, summarize } from "./webkit-parity.mjs";

test("balanced run order across rounds and sites", () => {
  assert.equal(new Set(sites).size, 20);
  assert.equal(plan.length, 400);
  for (const site of sites)
    for (const engine of ["browser", "chromium"]) {
      const rows = plan.filter((row) => row.site === site && row.engine === engine);
      assert.equal(rows.length, 10);
      assert.equal(rows.filter((row) => plan.indexOf(row) % 2 === 0).length, 5);
    }
});

const visit = {
  origin: "https://example.org",
  dpr: 2,
  w: 1198,
  h: 685,
  visible: true,
  type: "navigate",
  load: 300,
  dcl: 200,
};

test("accept floating point DPR rounding, reject hidden pages and discard private data", () => {
  for (const extra of [
    { visible: false },
    { type: "reload" },
    { load: 0 },
    { dpr: 1 },
    { origin: visit.origin + "/?token=x" },
  ]) {
    assert.equal(clean({ ...visit, ...extra }), null);
  }
  const sample = clean({
    ...visit,
    dpr: 2.00000003,
    path: "private",
    origins: { "https://other.org/?private": { h2: 1 } },
  });
  assert.equal(sample.dpr, 2);
  assert.doesNotMatch(JSON.stringify(sample), /private/u);
});

test("paired site medians exclude missing, blocked, mismatched and repeated samples", () => {
  const data = [0, 1, 40, 41, 80, 81, 120, 121].map((i) => ({
    i,
    ...plan[i],
    cold: clean(visit),
    warm: null,
  }));
  data[1].cold.load = 210;
  data[2].cold.blocked = true;
  data[4].cold.origin = "https://another.org";
  data[6].cold.w = 1000;
  const [first] = summarize(data);
  assert.equal(first.cold.pairs, 1);
  assert.equal(first.cold.chromium.load, 210);
  assert.equal(first.cold.browser.load, 300);
  assert.equal(first.cold.browser.lcp, null);
  assert.equal(first.warm.pairs, 0);
  assert.throws(() => summarize([...data, data[0]]));
  assert.throws(() => summarize([{ ...data[0], engine: "chromium" }]));
});

test("batch bounds cannot replay an already logged trial or cross a round", async () => {
  const { batch } = await import("./webkit-parity.mjs");
  assert.deepEqual(batch(20, 40, 20), plan.slice(20, 40));
  for (const args of [
    [20, 40, 21],
    [-1, 10, 0],
    [10, 10, 10],
    [0, 21, 0],
    [39, 41, 39],
    [400, 401, 400],
  ]) {
    assert.throws(() => batch(...args));
  }
});

test("a profile cleanup requires both the exact fixture identity and zero live handles", async () => {
  const { ownedProfile } = await import("./webkit-parity.mjs");
  const id = "88c1a8e2-69dd-4f6c-8561-34beb91cec98";
  const name = "Bench-" + id;
  assert.ok(ownedProfile({ id, name }, name, 0));
  for (const args of [
    [{ id, name }, name, 1],
    [{ id, name }, "Peer", 0],
    [{ id: "default", name }, name, 0],
    [{ id: "../" + id, name }, name, 0],
    [{ id, name: "Peer" }, "Peer", 0],
  ])
    assert.equal(ownedProfile(...args), false);
});

test("timings label the engine and cache state, with paired counts per metric", async () => {
  const { timingTable } = await import("./webkit-parity.mjs");
  const data = [0, 1].map((i) => ({
    i,
    ...plan[i],
    cold: clean({ ...visit, load: 410 + i }),
    warm: clean({ ...visit, load: 110 + i }),
  }));
  const [header, cold, warm] = timingTable(data)
    .trim()
    .split("\n")
    .map((line) => line.split("\t"));
  assert.deepEqual(header.slice(0, 5), [
    "Site",
    "Visit",
    "Load pairs",
    "Browser load (ms)",
    "Chromium load (ms)",
  ]);
  assert.deepEqual(cold.slice(0, 8), [sites[0], "cold", "1", "410", "411", "0", "-", "-"]);
  assert.deepEqual(warm.slice(0, 5), [sites[0], "warm", "1", "110", "111"]);
});

test("resume only a contiguous plan prefix, never an unordered or incomplete log line", async () => {
  const { resumeBatch } = await import("./webkit-parity.mjs");
  const row = (i) => JSON.stringify({ i, ...plan[i], cold: null, warm: null }) + "\n";
  assert.deepEqual(resumeBatch(row(0) + row(1), 2, 4), plan.slice(2, 4));
  assert.deepEqual(resumeBatch("", 0, 2), plan.slice(0, 2));
  for (const log of [row(1) + row(0), row(0) + row(0), row(0) + row(1).trim(), row(0), row(0) + row(2)]) {
    assert.throws(() => resumeBatch(log, 2, 4));
  }
});

test("Google Chrome and Chromium have separate paired baselines and headers", async () => {
  const { chromePlan, timingTable } = await import("./webkit-parity.mjs");
  assert.equal(chromePlan.length, 400);
  assert.equal(chromePlan.filter((t) => t.engine === "chrome").length, 200);
  const rows = [0, 1].map((i) => ({ i, ...chromePlan[i], cold: clean(visit), warm: null }));
  assert.throws(() => timingTable(rows, "chromium"));
  assert.throws(() => timingTable(rows, "other"));
  assert.match(timingTable(rows, "chrome"), /Google Chrome load \(ms\)/);
  assert.doesNotMatch(timingTable(rows, "chrome"), /Chromium/);
});

test("stop revisiting a blocked site in either engine, keeping the pair missing", async () => {
  const { excludedSites } = await import("./webkit-parity.mjs");
  const log = [{site:sites[0],warm:{status:405}}, {site:sites[1],cold:{blocked:true}}, {site:sites[2],cold:{status:200}}];
  assert.deepEqual([...excludedSites(log)], sites.slice(0,2));
});
