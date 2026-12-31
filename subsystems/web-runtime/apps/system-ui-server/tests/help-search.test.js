// The guides Help lists and searches, those of installed apps, and what the launcher finds for a question.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { guideLibrary, guideSections, questionWords } from "../src/server/help/GuideLibrary.js";
import { AgentInstalledDiscovery } from "../src/server/ai/tools/AgentInstalledDiscovery.js";
import { HelpSearchProvider } from "../src/server/search/providers/HelpSearchProvider.js";
import HelpRpc from "../src/server/rpc/HelpRpc.js";
import { SOURCES, sourceOf } from "../src/server/ai/permissions/PrivateReads.js";
import DesktopAppRegistryService from "../src/server/services/DesktopAppRegistryService.js";

const guide = (title, body, whom = "user") => `---\ntitle: ${title}\nguide: ${whom}\n---\n\n# ${title}\n\n${body}\n`;
const FILES = {
  "files/docs/usage.md": guide("Using Files", "Open a folder.\n\n## Move to the Trash\n\nPress Delete. The secretword is here."),
  "files/docs/index.md": guide("Files", "A short page."), "files/docs/development.md": guide("Files development", "secretword", "developer"),
  "settings/docs/panels/index.md": guide("Settings pages", "All pages."), "settings/docs/panels/printers.md": guide("Printers", "## Add a printer\n\nConnect it with a cable."),
};
const APPS = [["org.appmage.Files", "Files", "files"], ["org.appmage.Settings", "Settings", "settings"]]
  .map(([id, name, folder]) => ({ id, name, identity: { name }, package: { source: `subsystems/web-runtime/apps/${folder}/app.json` } }));

async function world(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "help-search-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const contractsRoot = path.join(root, "contracts"), appsRoot = path.join(root, "apps"), made = path.join(root, "made");
  const put = async (file, text) => { await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, text); };
  await put(path.join(contractsRoot, "catalogue.json"), JSON.stringify({ schemaVersion: 2, entries: [], sources: { apps: { apps: APPS } } }));
  for (const [name, text] of Object.entries(FILES)) await put(path.join(appsRoot, name), text);
  await put(path.join(made, "docs/index.md"), guide("Using Tea", "Boil water. secretword"));
  await put(path.join(root, "outside.md"), "# outside");
  await symlink(path.join(root, "outside.md"), path.join(made, "docs/leak.md"));
  const opened = [], launched = [];
  const services = {
    DesktopAppRegistryService: { launchApp: async (...args) => { launched.push(args); return { success: true }; },
      getApps: async () => [...APPS, { id: "com.maker.Tea", name: "Tea", icon: "tea", userInstalled: true, launchMode: "external" }, { id: "com.maker.Site", name: "Site", userInstalled: true, launchMode: "web" }] },
    CreationService: { appRoots: () => ({ acquire: async (id) => { opened.push(id); return { root: made }; } }) },
    OSConfigurationService: { getSettings: async () => ({ language: "en" }) },
  };
  const appServer = { getService: async (name) => services[name] || null };
  const library = guideLibrary(appServer, { discovery: new AgentInstalledDiscovery({ contractsRoot, appsRoot }) });
  const rpc = new HelpRpc(null, appServer);
  rpc._library = library;
  return { library, rpc, appServer, opened, launched };
}

test("the list has the guides for people, each app's first one, and installed apps by name without opening them", async (t) => {
  const { rpc, opened } = await world(t);
  const { ok, apps } = await rpc.listGuides();
  assert.equal(ok, true);
  assert.deepEqual(apps.map(({ app, start, builtIn, guides }) => [app, start, builtIn, guides.map((one) => one.reference)]), [
    ["org.appmage.Files", "org.appmage.Files/usage", true, ["org.appmage.Files/usage"]],
    ["org.appmage.Settings", "org.appmage.Settings/panels/index", true, ["org.appmage.Settings/panels/index", "org.appmage.Settings/panels/printers"]],
    ["com.maker.Tea", "com.maker.Tea/usage", false, []],
  ]);
  assert.deepEqual(opened, []);
});

test("an installed app's guide is read from its own files, never through a link that leads out of them", async (t) => {
  const { rpc } = await world(t);
  const answer = await rpc.getGuide({ reference: "com.maker.Tea/usage" });
  assert.deepEqual([answer.ok, answer.reference, answer.builtIn, answer.title], [true, "com.maker.Tea/index", false, "Using Tea"]);
  for (const reference of ["com.maker.Tea/leak", "com.maker.Tea/none", "com.maker.Site/usage", "com.maker.Unknown/usage"]) assert.equal((await rpc.getGuide({ reference })).code, "GUIDE_NOT_FOUND", reference);
});

test("what a maker wrote counts as somebody else's text for the Assistant, our own guides do not", async (t) => {
  const { rpc } = await world(t);
  const source = (method, result) => sourceOf("os_rpc_call", { method: `HelpRpc.${method}`, params: {} }, { ok: true, result }, { declarationOf: async () => ({ risk: "read" }) });
  assert.equal(await source("getGuide", await rpc.getGuide({ reference: "org.appmage.Files/usage" })), null);
  assert.equal(await source("getGuide", await rpc.getGuide({ reference: "com.maker.Tea/usage" })), SOURCES.app);
  assert.equal(await source("searchGuides", await rpc.searchGuides({ query: "printer" })), null);
  assert.equal(await source("listGuides", await rpc.listGuides()), SOURCES.app);
});

test("a question finds the part of the guide that answers it; a developer's guide is not searched", async (t) => {
  const { rpc } = await world(t);
  const { guides } = await rpc.searchGuides({ query: "How do I add a printer?" });
  assert.deepEqual([guides[0].reference, guides[0].section], ["org.appmage.Settings/panels/printers", "add-a-printer"]);
  assert.deepEqual((await rpc.searchGuides({ query: "secretword" })).guides.map((one) => one.reference), ["org.appmage.Files/usage"]);
  assert.deepEqual((await rpc.searchGuides({ query: "zzqq" })).guides, []);
  assert.deepEqual(questionWords("How do I connect to Wi-Fi?"), ["connect", "wi-fi"]);
  assert.deepEqual(guideSections("# T\n\na\n\n```\n## no\n```\n\n## Yes\n\nb").map((one) => one.anchor), ["", "yes"]);
});

test("the launcher answers a question with guides, other words only with a guide's name, and opens Help there", async (t) => {
  const { appServer, launched } = await world(t);
  const provider = new HelpSearchProvider(appServer);
  const [best] = await provider.search("how do I add a printer");
  assert.equal(best?.payload.guide, "org.appmage.Settings/panels/printers#add-a-printer");
  assert.deepEqual(await provider.search("secretword"), []);
  assert.equal((await provider.search("how do I zzqq"))[0].id, "help:open");
  await provider.execute(best);
  assert.deepEqual(launched, [["org.appmage.Help", { tab: "org.appmage.Settings/panels/printers#add-a-printer" }]]);
});

test("the old Settings page opens the app Help at the guide of Settings", async () => {
  const seen = [], real = DesktopAppRegistryService.prototype.launchApp;
  const self = { getApps: async () => APPS, launchApp: async (...args) => { seen.push(args); return { success: true }; }, log: { info() {}, warn() {}, debug() {} } };
  assert.deepEqual(await real.call(self, "org.appmage.Settings", { tab: "help", elevated: true, elevationToken: "x" }), { success: true });
  await real.call(self, "org.appmage.Settings", { url: "settings://help" });
  assert.deepEqual(seen.map(([id, options]) => [id, options.tab, options.elevated, options.elevationToken]), Array(2).fill(["org.appmage.Help", "org.appmage.Settings", false, null]));
});
