// Help's commands and state, the ones the window's own buttons and the Assistant use.
import test from "node:test";
import assert from "node:assert/strict";
import { helpComponent } from "./helpers/help-component-fixture.js";

const APPS = [{ app: "org.appmage.Settings", name: "Settings", start: "org.appmage.Settings/panels/index", guides: [] }];
const getGuide = ({ reference }) => (/none/u.test(reference) ? { ok: false, code: "GUIDE_NOT_FOUND" } : { ok: true, reference, app: reference.split("/")[0], title: reference, markdown: "# T" });
const ANSWERS = { "HelpRpc.getGuide": getGuide, "HelpRpc.listGuides": { ok: true, apps: APPS }, "HelpRpc.searchGuides": ({ query }) => ({ ok: true, guides: query === "wifi" ? [{ reference: "org.appmage.Settings/panels/wifi", section: "join", title: "Wi-Fi" }] : [] }),
  "HelpRpc.getOnlineDocsUrl": { ok: true, url: "https://own.example.test/docs" }, "DesktopAppRegistryRpc.launchApp": { success: true } };
const launches = (calls) => calls.filter(([method]) => method === "DesktopAppRegistryRpc.launchApp").map(([, options]) => options);

test("a guide opens by its app or its name, and Back and Forward return to the place that was read", async () => {
  const { app, run, shown, destroy } = helpComponent(ANSWERS);
  await run("help.guide.open", { guide: "org.appmage.Settings" });
  assert.equal(app.readHelpState().guide.reference, "org.appmage.Settings/panels/index");
  assert.deepEqual([app.readHelpState().canGoBack, app.readHelpState().canGoForward], [false, false]);
  app.guide.scrollTop = 340;
  await run("help.guide.open", { guide: "org.appmage.Settings/panels/wifi#join" });
  app.guide.scrollTop = 80;
  await run("help.guide.back");
  assert.deepEqual(shown.at(-1), ["org.appmage.Settings/panels/index", 340]);
  await run("help.guide.forward");
  assert.deepEqual(shown.at(-1), ["org.appmage.Settings/panels/wifi", 80]);
  await run("help.guide.back");
  await run("help.guide.open", { guide: "org.appmage.Files/usage" });
  assert.equal(app.readHelpState().canGoForward, false, "a new way forward replaces the old one");
  destroy();
});

test("a guide that is not there is said in its place, and Back is not offered for it", async () => {
  const { app, run, shown, destroy } = helpComponent(ANSWERS);
  await run("help.guide.open", { guide: "org.appmage.Settings" });
  for (const guide of ["org.appmage.None/usage-none", "../../etc/passwd"]) {
    await assert.rejects(run("help.guide.open", { guide }));
    assert.equal(shown.at(-1), "failed");
  }
  assert.equal(app.readHelpState().canGoBack, false);
  destroy();
});

test("a slow guide does not replace the one asked for after it", async () => {
  let release;
  const { app, destroy } = helpComponent({ ...ANSWERS, "HelpRpc.getGuide": async (params) => { if (/slow/u.test(params.reference)) await new Promise((done) => { release = done; }); return getGuide(params); } });
  const slow = app.show("org.appmage.Files/slow");
  await app.show("org.appmage.Files/quick");
  release();
  await assert.rejects(slow, { code: "STALE_TARGET" });
  assert.equal(app.readHelpState().guide.reference, "org.appmage.Files/quick");
  destroy();
});

test("a search finds guides, an empty one shows the apps, and one that failed says so", async () => {
  const { app, run, destroy } = helpComponent(ANSWERS);
  await run("help.search.set", { query: " wifi " });
  assert.deepEqual(app.readHelpState().found, [{ reference: "org.appmage.Settings/panels/wifi", section: "join", title: "Wi-Fi" }]);
  await run("help.search.set", { query: "zzz" });
  assert.deepEqual([app.readHelpState().found, app.found], [[], []]);
  await run("help.search.set", { query: "" });
  assert.equal(app.found, null);
  destroy();
  const broken = helpComponent({ ...ANSWERS, "HelpRpc.searchGuides": () => { throw new Error("ECONNREFUSED /run/x"); } });
  await broken.app.search("wifi");
  assert.equal(broken.app.readHelpState().searchFailed, true);
  assert.equal(broken.shown.at(-1), "The guides could not be searched.");
  broken.destroy();
});

test("the online documentation opens at the portal's address, and not while offline", async () => {
  const { app, run, calls, destroy } = helpComponent(ANSWERS);
  await run("help.online.open");
  assert.deepEqual(launches(calls), [{ id: "org.appmage.Browser", url: "https://own.example.test/docs" }]);
  app.connectivityState = { state: "unavailable" };
  assert.equal(app.readHelpState().onlineDocs, false);
  await assert.rejects(run("help.online.open"));
  assert.equal(launches(calls).length, 1);
  destroy();
});

test("the keyboard shortcuts are the page of Settings, and a launch that was refused is not called opened", async () => {
  const { run, calls, destroy } = helpComponent(ANSWERS);
  await run("help.shortcuts.open");
  assert.deepEqual(launches(calls), [{ id: "org.appmage.Settings", tab: "keyboard" }]);
  destroy();
  const refused = helpComponent({ ...ANSWERS, "DesktopAppRegistryRpc.launchApp": { success: false, error: "no" } });
  await assert.rejects(refused.run("help.shortcuts.open"));
  refused.destroy();
});
