// First-Run spec §2 rules 2-4: online desktop widgets refresh when the connection comes
// back and on a timer, skip the network offline, keep their last data, say "No connection" instead
// of "Updating" for ever, and never call Ethernet "Offline".
import test from "node:test";
import assert from "node:assert/strict";
import { createCanvasFixture } from "./helpers/desktop-canvas-fixture.js";
import * as canvasModule from "../src/client/components/desktop/OsDesktopCanvas.js";

const conn = (state, generation = 1) => ({ state, reason: state, captivePortalUrl: null, clockSuspect: false, since: 1, generation });

function fixture(widgets) {
  const bodies = new Map(widgets.map((w) => [w.id, { dataset: {}, innerHTML: "", querySelector: () => null }]));
  const owner = createCanvasFixture();
  owner.layout = { widgets };
  owner.t = (value) => value;
  owner.escape = (value) => value;
  owner.isOnCurrentWorkspace = () => true;
  owner.element = { querySelector: (selector) => bodies.get(/data-widget-id="([^"]+)"/u.exec(selector)?.[1]) || null };
  owner.renderClockWidget = (body, widget) => { body.innerHTML = owner.weatherSummaryMarkup(widget); };
  return { owner, bodies };
}

test("weather refreshes once when the connection comes back, not only at login", async () => {
  const clock = { id: "c", type: "clock", showWeather: true, latitude: 1, longitude: 2 };
  const { owner, bodies } = fixture([clock]);
  let calls = 0;
  owner.rpc = async (method) => {
    assert.equal(method, "WeatherRpc.current");
    calls += 1;
    return { ok: true, current: { temperature_2m: 21, apparent_temperature: 20, wind_speed_10m: 5 } };
  };
  owner.connectivityChanged(conn("unavailable", 1));
  await owner.refreshRemoteWidgets();
  assert.equal(calls, 0, "offline: no request");
  assert.match(bodies.get("c").innerHTML, /No connection/u, "not 'Updating' for ever");
  assert.equal(owner.connectivityChanged(conn("available", 2)), true);
  await owner._remoteRefreshing;
  assert.equal(calls, 1);
  assert.match(bodies.get("c").innerHTML, /<strong>21°<\/strong>/u);
  // Offline again: the last forecast stays.
  owner.connectivityChanged(conn("unavailable", 3));
  await owner._remoteRefreshing;
  assert.match(bodies.get("c").innerHTML, /<strong>21°<\/strong>/u);
  assert.equal(calls, 1);
});

test("refreshes never overlap and a refresh timer is armed once per canvas", async () => {
  const clock = { id: "c", type: "clock", showWeather: true, latitude: 1, longitude: 2 };
  const { owner } = fixture([clock]);
  let calls = 0, release;
  owner.rpc = async () => { calls += 1; await new Promise((resolve) => { release = resolve; }); return { ok: false }; };
  const first = owner.refreshRemoteWidgets();
  const second = owner.refreshRemoteWidgets();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 1);
  release(); await first; await second;
  const intervals = [];
  const realSetInterval = globalThis.setInterval;
  globalThis.setInterval = (fn, ms) => { intervals.push(ms); return 1; };
  try {
    owner.onConnectivity = () => () => {};
    owner.watchRemoteWidgets();
    owner.watchRemoteWidgets();
  } finally { globalThis.setInterval = realSetInterval; }
  assert.deepEqual(intervals, [canvasModule.REMOTE_WIDGET_REFRESH_MS]);
});

test("the network tile says Wired on Ethernet and No connection only when there is none", () => {
  const { owner } = fixture([]);
  assert.equal(owner.networkTileLabel({ wifiStatus: { connected: true, ssid: "Home" } }), "Home");
  assert.equal(owner.networkTileLabel({ wifiStatus: { connected: false }, wiredConnected: true }), "Wired");
  assert.equal(owner.networkTileLabel({ wifiStatus: { connected: false }, connectivity: conn("unavailable") }), "No connection");
  assert.equal(owner.networkTileLabel({ wifiStatus: { connected: false }, connectivity: conn("blocked") }), "Sign in to this network");
  assert.notEqual(owner.networkTileLabel({ wifiStatus: { connected: false } }), "Offline");
});

test("news keeps its last stories when a refresh fails, and fetches nothing offline", async () => {
  const news = { id: "n", type: "news" };
  const { owner, bodies } = fixture([news]);
  const body = bodies.get("n");
  body.innerHTML = '<button class="news-row">Old story</button>';
  body.querySelector = (selector) => (selector === ".news-row" && body.innerHTML.includes("news-row") ? {} : null);
  const realFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = async () => { fetches += 1; return new Response("<html>sign in</html>", { status: 200, headers: { "content-type": "text/html" } }); };
  try {
    await owner.refreshRemoteWidgets();
    assert.equal(fetches, 1);
    assert.match(body.innerHTML, /Old story/u, "a sign-in page does not replace the stories");
    owner.connectivityChanged(conn("unavailable", 1));
    await owner.refreshRemoteWidgets();
    assert.equal(fetches, 1, "offline: no request");
    assert.match(body.innerHTML, /Old story/u);
  } finally { globalThis.fetch = realFetch; }
});
