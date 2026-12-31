// TASK-903: Help reads the guides installed with each app (offline, no network), and the
// online documentation address is built from OSSupernet.getPortalUrl(), never a fixed host.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import HelpRpc, { onlineDocsUrl } from "../src/server/rpc/HelpRpc.js";
import { GuideLibrary, stripFrontMatter, guideTitle } from "../src/server/help/GuideLibrary.js";
import { AgentInstalledDiscovery } from "../src/server/ai/tools/AgentInstalledDiscovery.js";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../..");

function rpcWithPortal(portal) {
  const appServer = { getService: async (name) => (name === "OSSupernet" ? { getPortalUrl: async () => portal.url } : null) };
  return new HelpRpc(null, appServer);
}

test("AC3: the online documentation address is <getPortalUrl()>/docs and follows a changed portal", async () => {
  const portal = { url: "https://portal.example.test/" };
  const rpc = rpcWithPortal(portal);
  assert.deepEqual(await rpc.getOnlineDocsUrl(), { ok: true, url: "https://portal.example.test/docs" });
  portal.url = "http://localhost:3000";
  assert.deepEqual(await rpc.getOnlineDocsUrl(), { ok: true, url: "http://localhost:3000/docs" });
  assert.throws(() => onlineDocsUrl(""), { code: "NO_PORTAL_URL" });
});

test("AC2: an installed guide is read from the app's docs folder, front matter removed", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "help-rpc-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const contractsRoot = path.join(root, "contracts");
  const appsRoot = path.join(root, "apps");
  await mkdir(contractsRoot);
  await mkdir(path.join(appsRoot, "settings", "docs", "panels"), { recursive: true });
  const app = { id: "org.appmage.Settings", package: { source: "subsystems/web-runtime/apps/settings/app.json" } };
  await writeFile(path.join(contractsRoot, "catalogue.json"), JSON.stringify({ schemaVersion: 2, entries: [], sources: { apps: { apps: [app] } } }));
  await writeFile(path.join(appsRoot, "settings", "docs", "panels", "index.md"), "---\ntitle: Settings guide\nguide: user\n---\n\n# Settings\n\n- [Display](display.md)\n");
  await writeFile(path.join(root, "outside.md"), "# secret\n");

  const rpc = rpcWithPortal({ url: "https://unused.test" });
  rpc._library = new GuideLibrary(rpc.appServer, { discovery: new AgentInstalledDiscovery({ contractsRoot, appsRoot }) });
  const guide = await rpc.getGuide({ reference: "org.appmage.Settings/panels/index" });
  assert.equal(guide.ok, true);
  assert.equal(guide.reference, "org.appmage.Settings/panels/index");
  assert.equal(guide.builtIn, true);
  assert.equal(guide.title, "Settings guide");
  assert.doesNotMatch(guide.markdown, /^---/u);
  assert.match(guide.markdown, /\[Display\]\(display\.md\)/u);

  // A missing guide, another app's name, a section or a path out of the docs folder: a typed answer, no throw.
  for (const reference of ["org.appmage.Settings/panels/nope", "org.appmage.Nope/index", "org.appmage.Settings/index#x", "org.appmage.Settings/../../outside"]) {
    assert.deepEqual(await rpc.getGuide({ reference }), { ok: false, code: "GUIDE_NOT_FOUND", reference }, reference);
  }
});

test("AC2: the guide Help opens first exists in the installed layout (repository = /usr/share/appmage/web-runtime)", async () => {
  const { HELP_HOME } = await import("../../help/src/client/helpGuide.js");
  const rpc = rpcWithPortal({ url: "https://unused.test" });
  rpc._library = new GuideLibrary(rpc.appServer, { discovery: new AgentInstalledDiscovery({ contractsRoot: path.join(repo, "project/agent-contracts/generated"), appsRoot: path.join(repo, "subsystems/web-runtime/apps") }) });
  const guide = await rpc.getGuide({ reference: HELP_HOME });
  assert.equal(guide.ok, true, JSON.stringify(guide));
  assert.ok(guide.title.length > 0);
});

test("guide helpers: front matter and title", () => {
  assert.equal(stripFrontMatter("---\na: b\n---\n# T\n"), "# T\n");
  assert.equal(guideTitle("# Only a heading\ntext"), "Only a heading");
  assert.equal(guideTitle("---\ntitle: \"Quoted\"\n---\n# H"), "Quoted");
});
