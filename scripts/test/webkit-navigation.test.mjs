import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";

const script = await readFile(new URL("./webkit-navigation.js", import.meta.url), "utf8");
const sample = (navigation, resources = []) => JSON.parse(runInNewContext(script, {
  document: { hidden: false, title: "sensitive title", querySelector: () => null },
  location: { origin: "https://example.org" },
  innerWidth: 900, innerHeight: 700, devicePixelRatio: 2,
  URL, PerformanceObserver: {supportedEntryTypes: []},
  performance: {
    getEntriesByName: () => [{startTime: 40}],
    getEntriesByType: type => type === "navigation" ? [navigation] : resources,
  },
}));

test("incomplete navigation is never counted", () => {
  assert.equal(sample({loadEventEnd: 0}), null);
});
test("resource rows retain phases without URLs or invented cross-origin timings", () => {
  const data = sample({type: "navigate", responseEnd: 28, domInteractive: 32,
    domContentLoadedEventStart: 45, domContentLoadedEventEnd: 46, loadEventEnd: 80}, [
    {name: "https://sensitive.example/secret?password=x", initiatorType: "script",
      startTime: 5, requestStart: 0, responseStart: 0, responseEnd: 35},
  ]);
  assert.doesNotMatch(JSON.stringify(data), /sensitive|secret|password/);
  assert.equal(data.resources[0].requestStart, null);
  assert.equal(data.resources[0].responseEnd, 35);
  assert.equal(data.resources[0].sameOrigin, false);
  assert.deepEqual([data.responseEnd,data.interactive,data.fcp,data.dcl,data.dclEnd,data.load],
    [28,32,40,45,46,80]);
});
