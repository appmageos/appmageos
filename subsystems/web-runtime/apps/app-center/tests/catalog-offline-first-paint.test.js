// Opening App Center offline flashed red error text before "You're offline".
// A failed catalog read must keep the neutral loading state until the one connectivity signal is
// known (with a deadline), then say the network condition in a neutral tone, never the raw
// provider message and never in the error colour (First-Run Experience spec §2, §4).
import test from "node:test";
import assert from "node:assert/strict";
import { CATALOG_NOTICE_WORDS, FirstSignal, catalogFailure } from "../src/client/CatalogNetworkNotice.js";
import { appCenterComponent } from "./helpers/app-center-component-fixture.js";

const conn = (state) => ({ state, reason: state, captivePortalUrl: null, generation: 1 });
const RAW = "AppMageOS Store: fetch failed (getaddrinfo ENOTFOUND os.example)";

function fakeWorkspace() {
  const status = { textContent: "", classes: new Set(), history: [] };
  status.classList = { toggle(name, on) { if (on) status.classes.add(name); else status.classes.delete(name); } };
  const grid = { innerHTML: "SKELETON", history: [],
    setAttribute() {}, removeAttribute() {}, replaceChildren() { this.innerHTML = ""; },
    querySelector(selector) { return selector === ".ac-retry-btn" ? { addEventListener() {} } : null; } };
  const host = { querySelector(selector) {
    if (selector === ".ac-status") return status;
    if (selector === ".ac-grid") return grid;
    if (selector === ".ac-grid .ac-connection-error") return grid.innerHTML.includes("ac-connection-error") ? {} : null;
    return null;
  } };
  return { host, status, grid };
}

function offlineApp({ explicitCatalog = false } = {}) {
  const app = appCenterComponent();
  const { host, status, grid } = fakeWorkspace();
  app.workspaceHost = host;
  app.t = (value) => value;
  app.escape = (value) => String(value);
  app.titlebar = { sync() {}, destroy() {} };
  app.view = "discover";
  app.discoverType = "web";
  app.state = { providers: [{ id: "appmage", runtimeType: "web", explicitCatalog }] };
  app.firstSignal = new FirstSignal({ deadlineMs: 60_000 });
  app.rpc = async (method) => {
    if (method === "AppCenterRpc.browse") return { apps: [], providerErrors: [RAW], problem: "offline" };
    if (method === "AvailabilityRpc.check") return { available: false, words: "You're offline. This needs the internet.", action: { kind: "settings", label: "Open Wi-Fi settings", rpc: "X.y", params: {} } };
    return null;
  };
  // Every status the person could see, with its colour.
  const setStatus = app.setStatus.bind(app);
  app.setStatus = (message, tone) => { setStatus(message, tone); status.history.push({ text: status.textContent, red: status.classes.has("error") }); };
  return { app, status, grid };
}

for (const explicitCatalog of [false, true]) {
  test(`offline App Center keeps a neutral loading state until the signal, then a neutral offline notice (explicit catalog: ${explicitCatalog})`, async () => {
    const { app, status, grid } = offlineApp({ explicitCatalog });
    const loading = app.loadApps({ fast: true });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.match(grid.innerHTML, /ac-skeleton/u, "the loading skeleton stays while the signal is not known");
    assert.ok(status.history.every((entry) => !entry.red && !entry.text.includes("AppMageOS Store")), `no red or raw text before the signal: ${JSON.stringify(status.history)}`);
    await app.connectivityChanged(conn("unavailable"));
    await loading;
    const shown = grid.innerHTML + status.textContent;
    assert.match(shown, /You're offline\. App Center will refresh when you're back online\./u);
    assert.doesNotMatch(shown, /AppMageOS Store|ENOTFOUND/u, "never the provider's raw message");
    assert.ok(status.history.every((entry) => !entry.red), `never the error colour for offline: ${JSON.stringify(status.history)}`);
    if (!explicitCatalog) assert.match(grid.innerHTML, /data-tone="notice"/u);
    app.destroy?.();
  });
}

test("the first-signal wait has a deadline and ends by itself", async () => {
  const gate = new FirstSignal({ deadlineMs: 10 });
  assert.equal(await gate.wait(), false, "deadline reached without a signal");
  const known = new FirstSignal({ deadlineMs: 60_000 });
  const waiting = known.wait();
  known.arrived();
  assert.equal(await waiting, true);
});

test("a failure with no network cause is the plain sentence; a network cause is a neutral notice", () => {
  assert.equal(catalogFailure({ connectivity: conn("available") }).kind, "sources");
  assert.equal(catalogFailure({ connectivity: conn("available") }).tone, "error");
  const offline = catalogFailure({ connectivity: conn("unavailable") });
  assert.equal(offline.words, CATALOG_NOTICE_WORDS.offline);
  assert.equal(offline.tone, "notice");
  assert.equal(catalogFailure({ connectivity: conn("blocked") }).kind, "network-sign-in");
});
