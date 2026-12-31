// The switches for automatic updates, and why an app was not updated (unified-app-center.md §17).
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { AutomaticUpdatesView } from "../src/client/AutomaticUpdatesView.js";
import { ASKS, WAITS } from "../../system-ui-server/src/server/services/app-center/AutomaticUpdates.js";

const view = (state, rpc = async () => state) => Object.assign(new AutomaticUpdatesView({ t: text => text, log: { warn() {} }, isBuiltIn: () => false, rpc }), { state });
const entry = extra => ({ provider: "cli", appId: "tool", version: "2", ...extra });
const app = { provider: "cli", id: "tool", version: "2", updateAvailable: true, installed: true };

test("every reason the service can give has its own words", () => {
  for (const [state, reasons] of [["asks", ASKS], ["waiting", [...WAITS, "offline", "metered", "battery", "live-session"]]])
    for (const reason of reasons) assert.match(view({ enabled: true, off: [], apps: [entry({ state, reason })] }).reasonHtml(app), /data-testid="ac-auto-reason">[A-Z]/, reason);
});

test("a reason for another version, or while updates are off, isn't shown", () => {
  const apps = [entry({ state: "asks", reason: "permissions" })];
  assert.equal(view({ enabled: true, off: [], apps }).reasonHtml({ ...app, version: "3" }), "");
  assert.equal(view({ enabled: false, off: [], apps }).reasonHtml(app), "");
  assert.equal(view({ enabled: true, off: [{ provider: "cli", appId: "tool" }], apps }).reasonHtml(app), "");
});

test("the switches show the state; the app's can't be used while all are off", () => {
  assert.match(view({ enabled: true, off: [], apps: [], waitingFor: "metered" }).libraryHtml(), /data-auto-updates checked[\s\S]*metered/);
  assert.match(view({ enabled: true, off: [], apps: [] }).detailsHtml(app), /data-auto-update-app checked/);
  assert.match(view({ enabled: false, off: [], apps: [] }).detailsHtml(app), /disabled[\s\S]*off for all apps/);
  assert.equal(view({ enabled: true, off: [], apps: [] }).detailsHtml({ ...app, installed: false }), "");
});

test("the switch goes back when the change failed", async () => {
  const made = view({ enabled: true, off: [], apps: [] });
  const box = { checked: false, addEventListener(_type, run) { this.change = run; } };
  const asked = [];
  made.app.runCommand = async (...call) => { asked.push(call); return null; };
  made.wire({ querySelector: () => box }, app);
  await box.change();
  assert.deepEqual(asked, [["appcenter.updates.automatic.set", { enabled: false, provider: "cli", id: "tool" }]]);
  assert.deepEqual([box.checked, box.disabled], [true, false]);
});

test("the reason is readable in a narrow window: it wraps, unlike the lines beside it", async () => {
  const source = await readFile(new URL("../src/client/components/OsAppCenterApp.js", import.meta.url), "utf8");
  assert.match(source, /\.ac-list-copy p\.ac-auto-reason\{white-space:normal\}/);
});
