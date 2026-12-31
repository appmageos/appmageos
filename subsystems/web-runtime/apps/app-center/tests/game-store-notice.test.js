// Steam and Heroic say before installing who makes the package and that some online games don't run on Linux: in App
// Center (card and details, translated) and in every answer the Assistant and os-cfg get. steam-and-games.md, section 12.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { FlatpakSource } from "../../system-ui-server/src/server/services/app-center/FlatpakSource.js";
import { AppCenterModel } from "../src/client/AppCenterModel.js";
import { appCenterComponent } from "./helpers/app-center-component-fixture.js";

const STEAM = "com.valvesoftware.Steam", HEROIC = "com.heroicgameslauncher.hgl", OTHER = "org.gimp.GIMP";
const catalog = { schemaVersion: 1, apps: [STEAM, HEROIC, OTHER].map(id => ({ id, name: id, category: "games", sizeBytes: 1 })) };

function source(installed = "") {
  const center = { log: { warn() {} }, enabledRepository: async () => ({ id: "appmage-flatpak" }), loadManagedCatalog: async () => catalog,
    inferCategories: () => ["games"], run: async () => ({ stdout: installed }) };
  return Object.assign(Object.create(FlatpakSource.prototype), { center });
}

test("the catalogue, a search, the details, the plan and the installed list carry it, for these two only", async (t) => {
  t.mock.method(globalThis, "fetch", async () => ({ ok: true, json: async () => ({ name: "x", description: "from Flathub" }) }));
  const flatpak = source(`${STEAM}\tSteam\t1\tflathub\t1 MB\n${OTHER}\tGIMP\t3\tflathub\t1 MB\n`);
  const byId = rows => Object.fromEntries(rows.map(row => [row.id, row.notice]));
  const listed = byId(await flatpak.browse());
  assert.match(listed[STEAM], /not by Valve/);
  assert.match(listed[HEROIC], /not by Epic, GOG or Amazon/);
  for (const id of [STEAM, HEROIC]) {
    assert.match(listed[id], /some online games don't allow it/);
    assert.equal((await flatpak.details(id)).notice, listed[id]);
    assert.equal((await flatpak.plan(id, {})).notice, listed[id]);
  }
  assert.equal(byId(await flatpak.browse("valvesoftware"))[STEAM], listed[STEAM]);
  assert.equal(byId(await flatpak.installed())[STEAM], listed[STEAM]);
  assert.equal(listed[OTHER], undefined);
  assert.equal("notice" in await flatpak.plan(OTHER, {}), false);
  assert.equal("notice" in await flatpak.details("constructor"), false);
  await assert.rejects(flatpak.plan(STEAM, { destination: "box" }), /Box destination/);
});

test("App Center shows it in the person's language, as text", (t) => {
  const app = appCenterComponent();
  t.after(() => app.destroy());
  app.tKnown = text => `<b>${text}</b>`;
  const html = app.appNotice({ notice: "made by volunteers" });
  assert.match(html, /data-testid="ac-notice"/);
  assert.match(html, /&lt;b&gt;made by volunteers&lt;\/b&gt;/);
  assert.equal(app.appNotice({}), "");
});

test("the card and the details both use it", async () => {
  const code = await readFile(new URL("../src/client/components/OsAppCenterApp.js", import.meta.url), "utf8");
  assert.match(code.slice(code.indexOf("const renderCard")), /app\.installed \? "" : this\.appNotice\(app\)/);
  assert.match(code.slice(code.indexOf("async showAppDetails")), /this\.appNotice\(details\)/);
});

test("the window's catalogue for the Assistant carries it too", () => {
  const model = new AppCenterModel({ app: { canInstall: () => true } });
  model.taskFor = () => null;
  assert.equal(model.row({ id: STEAM, provider: "flatpak", notice: "n" }).notice, "n");
  assert.equal("notice" in model.row({ id: OTHER, provider: "flatpak" }), false);
});

test("every notice is translated in all languages", async () => {
  for (const language of ["en", "es", "ar", "ta", "hi"]) {
    const words = JSON.parse(await readFile(new URL(`../../system-ui-server/src/client/i18n/${language}.json`, import.meta.url), "utf8"));
    for (const notice of Object.values(FlatpakSource.notices)) {
      assert.ok(words[notice], `${language}: ${notice}`);
      if (language !== "en") assert.notEqual(words[notice], notice);
    }
  }
});
