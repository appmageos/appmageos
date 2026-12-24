import test from "node:test";
import assert from "node:assert/strict";
import { withBrowser } from "./helpers/browser-component-fixture.js";

const HOUR = 3_600_000;
const read = (component, key) => JSON.parse(component.profileStorage.getItem(`appmage.browser.${key}`) || "null");

function fill(component) {
  const now = Date.now();
  const visit = (host, hours) => ({ url: `https://${host}/`, title: host, visitCount: 1, lastVisitTime: now - hours * HOUR });
  const store = (key, value) => component.profileStorage.setItem(`appmage.browser.${key}`, JSON.stringify(value));
  store("history", [visit("now.example", 0.5), visit("today.example", 5), visit("week.example", 50), visit("old.example", 500)]);
  store("recentlyClosed", [{ kind: "tab", closedAt: now - 5 * HOUR }, { kind: "tab", closedAt: now - HOUR / 2 }]);
  store("session", { tabs: [{ id: "a", url: "https://old.example/" }] });
  store("favicons", { "https://now.example": "data:image/png;base64,AA==", "https://old.example": "data:image/png;base64,AA==" });
  component.bus.clearBrowsingData = async options => ({ ok: true, options });
}
const hosts = component => component.historyStore.get().map(entry => entry.title);

test("deleting the last hour, day or week keeps what is older", () => withBrowser(async ({ component }) => {
  for (const [timeRange, kept, closed] of [["hour", ["today.example", "week.example", "old.example"], 1], ["day", ["week.example", "old.example"], 0], ["week", ["old.example"], 0]]) {
    fill(component);
    await component.clearBrowsingData({ timeRange, types: ["history"] });
    assert.deepEqual(hosts(component), kept, timeRange);
    assert.equal(read(component, "recentlyClosed").length, closed, timeRange);
    assert.ok(read(component, "session"), "the open tabs' session stays");
    assert.deepEqual(Object.keys(read(component, "favicons")), ["https://old.example"]);
  }
}));

test("all time deletes everything, and history is left alone when it was not chosen", () => withBrowser(async ({ component }) => {
  fill(component);
  await component.clearBrowsingData({ timeRange: "all", types: ["cookies"] });
  assert.equal(hosts(component).length, 4);
  await component.clearBrowsingData({ timeRange: "all", types: ["history"] });
  assert.deepEqual([hosts(component), read(component, "recentlyClosed"), read(component, "session"), read(component, "favicons")], [[], null, null, null]);
}));
