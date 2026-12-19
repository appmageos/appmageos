// First-run spec §5: while trying AppMageOS, /var is memory. Every large download
// (local AI models, App Center installs and updates) asks one shared check first and the person
// reads the same translated words; a download that cannot fit is refused, a tight one needs a yes.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { liveSpace, assertLiveSpace, LIVE_SPACE_WORDS } from "../src/server/helpers/availability.js";
import { LocalModelCatalogService } from "../src/server/ai/LocalModelCatalogService.js";
import { DesktopComponentBase } from "../src/client/components/DesktopComponentBase.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GiB = 1024 ** 3;
const live = (freeBytes) => ({ media: "live", freeBytes });

test("the verdict: installed never warns; live warns past half of what is left and refuses what cannot fit", async () => {
  assert.equal((await liveSpace(50 * GiB, { media: "installed", freeBytes: 1 })).verdict, "ok");
  assert.equal((await liveSpace(1 * GiB, live(4 * GiB))).verdict, "ok");
  const tight = await liveSpace(3 * GiB, live(4 * GiB));
  assert.deepEqual([tight.verdict, tight.confirmable, tight.words], ["tight", true, LIVE_SPACE_WORDS.tight]);
  const big = await liveSpace(5 * GiB, live(4 * GiB));
  assert.deepEqual([big.verdict, big.confirmable], ["too-large", false]);
  // Size unknown (App Center): only warns when little is left.
  assert.equal((await liveSpace(null, live(8 * GiB))).verdict, "ok");
  assert.equal((await liveSpace(null, live(1 * GiB))).verdict, "tight");
  // A /var that cannot be read is never a refusal.
  assert.equal((await liveSpace(5 * GiB, { media: "live", spacePath: "/nonexistent/appmage-test" })).verdict, "ok");
});

test("assertLiveSpace: tight needs the person's yes, too large is refused even with it", async () => {
  await assert.rejects(assertLiveSpace(3 * GiB, {}, live(4 * GiB)), { code: "LIVE_SPACE_TIGHT", message: LIVE_SPACE_WORDS.tight });
  await assertLiveSpace(3 * GiB, { confirmed: true }, live(4 * GiB));
  await assert.rejects(assertLiveSpace(5 * GiB, { confirmed: true }, live(4 * GiB)), { code: "LIVE_SPACE_TOO_LARGE", message: LIVE_SPACE_WORDS["too-large"] });
});

test("a model's download size comes from its catalog variant", () => {
  assert.equal(LocalModelCatalogService.downloadBytes({ ramRequiredMB: 1750 }), 1750 * 1024 * 1024);
  assert.equal(LocalModelCatalogService.downloadBytes({ downloadBytes: 42, ramRequiredMB: 1 }), 42);
  assert.equal(LocalModelCatalogService.downloadBytes({}), null);
});

test("every download entry point asks the one check; no feature has its own", () => {
  const src = (rel) => fs.readFileSync(path.join(HERE, "..", rel), "utf8");
  assert.match(src("src/server/rpc/LocalModelsRpc.js"), /await assertLiveSpace\(LocalModelCatalogService\.downloadBytes\(eligibility\.variant\), \{ confirmed: spaceConfirmed \}\)/);
  assert.match(src("src/server/services/AppCenterService.js"), /if \(operation !== "uninstall"\) await assertLiveSpace\(null, \{ confirmed: options\.spaceConfirmed === true \}\)/);
  const settings = fs.readFileSync(path.join(HERE, "../../settings/src/client/components/panels/LocalAiModelsPanel.js"), "utf8");
  assert.match(settings, /shell\.withLiveSpaceConfirm\(\(spaceConfirmed\) => shell\.rpc\("LocalModelsRpc\.download"/);
  const appCenter = fs.readFileSync(path.join(HERE, "../../app-center/src/client/components/OsAppCenterApp.js"), "utf8");
  assert.match(appCenter, /this\.withLiveSpaceConfirm\(spaceConfirmed => this\.rpc\(method/);
});

test("the client asks in the server's words and retries only after Download anyway", async () => {
  const asked = [];
  const component = Object.create(DesktopComponentBase.prototype);
  Object.assign(component, { t: (s) => s, confirmDialog: async (message, options) => { asked.push({ message, options }); return asked.length === 1; } });
  const calls = [];
  const call = async (confirmed) => {
    calls.push(confirmed);
    if (!confirmed) throw Object.assign(new Error(LIVE_SPACE_WORDS.tight), { code: "LIVE_SPACE_TIGHT" });
    return { taskId: "t1" };
  };
  assert.deepEqual(await component.withLiveSpaceConfirm(call), { taskId: "t1" });
  assert.deepEqual(calls, [false, true]);
  assert.equal(asked[0].message, LIVE_SPACE_WORDS.tight);
  assert.equal(asked[0].options.confirmLabel, "Download anyway");
  calls.length = 0;
  assert.equal(await component.withLiveSpaceConfirm(call), null, "No: nothing starts");
  assert.deepEqual(calls, [false]);
  await assert.rejects(component.withLiveSpaceConfirm(async () => { throw Object.assign(new Error("x"), { code: "LIVE_SPACE_TOO_LARGE" }); }), { code: "LIVE_SPACE_TOO_LARGE" });
});

// 2026-12-16, a review of all dialogs: the shared dialog reads `labels`, so a confirmLabel
// used to be dropped and the button said Yes. showDialog names the button by its action.
test("confirmLabel/cancelLabel become the dialog's button labels; explicit labels win", async () => {
  const requests = [];
  globalThis.window = { ...(globalThis.window || {}), AppMageDialog: { request: async (payload) => { requests.push(payload); return true; } } };
  const component = Object.create(DesktopComponentBase.prototype);
  Object.assign(component, { t: (s) => s, config: { title: "Test" } });
  await component.confirmDialog("Download it?", { title: "Little memory left", confirmLabel: "Download anyway" });
  assert.deepEqual(requests[0].labels, { primary: "Download anyway", secondary: "Cancel" });
  assert.equal("confirmLabel" in requests[0], false);
  await component.confirmDialog("Forget it?", { labels: { primary: "Forget", secondary: "Keep" }, confirmLabel: "Ignored" });
  assert.deepEqual(requests[1].labels, { primary: "Forget", secondary: "Keep" });
  await component.confirmDialog("Plain?", { title: "T" });
  assert.equal(requests[2].labels, undefined);
});
