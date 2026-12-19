// s08 on a test VM (2026-12-11): the background builder's own deploy was refused because its task said "Do not publish to
// the store", and once the Assistant deployed the app, "do app:local.me.Subscriptions:add-subscription" came back
// "No catalogue entry": a creation deployed as an app never told the catalogue overlay, so its commands never appeared.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { storeNotLocal } from "../src/server/ai/tools/AgentToolLoop.js";
import { catalogueOverlay } from "../src/server/app-runtime/InstalledApps.js";
import { AgentCatalogue } from "../src/server/ai/catalogue/AgentCatalogue.js";
import { buildAgentPrompt } from "../src/server/ai/prompts/AgentPrompts.js";
import { createCommandRegistry } from "../src/server/ai/commands/index.js";

const deploy = { method: "CreationRpc.deploy", params: { project: "app-local-me-subscriptions" } };

test("a store the ask says not to use does not make a deploy a store install", () => {
  const task = "Build a new AppMageOS full app called 'Subscriptions' that tracks the user's subscriptions. Run create check, then `create review`, and `create deploy` so it is installed on this computer. Do not publish to the store, do not sign in anywhere, and do not run sudo.";
  assert.equal(storeNotLocal("os_rpc_call", deploy, task), null);
  assert.match(storeNotLocal("os_rpc_call", deploy, "Install the top-rated habit tracker, and don't change anything else.") || "", /AppStoreRpc\.search/u);
});

test("an app installed without an invalidate still reaches the catalogue", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "installed-cmds-"));
  try {
    const t0 = Date.now();
    let now = t0;
    const catalogue = new AgentCatalogue({ document: { apps: [], entries: [] }, installed: () => catalogueOverlay(home, { now }) });
    await catalogue.load();
    assert.equal(catalogue.byId.has("app:local.me.subscriptions:add-subscription"), false);
    const dir = path.join(home, "appmage", "apps", "local.me.subscriptions");
    await fs.mkdir(path.join(dir, "versions", "1"), { recursive: true });
    await fs.writeFile(path.join(dir, "state.json"), JSON.stringify({ id: "local.me.subscriptions", current: 1, versions: [1], kind: "app", trust: "local" }));
    await fs.writeFile(path.join(dir, "versions", "1", "app.json"), JSON.stringify({ schemaVersion: 1, id: "local.me.subscriptions", kind: "app", name: "Subscriptions", version: "1.0.0",
      backend: { mode: "proxy", entry: "src/server/main.js" },
      commands: [{ id: "add-subscription", title: "Add Subscription", description: "Add a subscription.", risk: "local-write", handler: "backend",
        input: { type: "object", properties: { service: { type: "string" } }, required: ["service"], additionalProperties: false } }] }));
    now = t0 + 31_000; // past the overlay's safety TTL
    await catalogue.load();
    assert.equal(catalogue.byId.has("app:local.me.subscriptions:add-subscription"), true);
  } finally { await fs.rm(home, { recursive: true, force: true }); }
});

test("deploying a creation as an app tells the catalogue overlay", async () => {
  const src = await fs.readFile(new URL("../src/server/services/CreationService.js", import.meta.url), "utf8");
  const deployApp = src.slice(src.indexOf("if (creation.kind === \"app\") {"), src.indexOf("throw Object.assign(new Error(`Unknown kind"));
  assert.match(deployApp, /packages\(\)\.refreshRegistry\(\)/u);
});

// s08 retake (2026-12-11): the person added Netflix in the app's own window, and the Assistant's Spotify reply
// said Netflix "wasn't added by me ... you may want to check it". Rows it didn't add are the person's own.
test("every profile's prompt says entries in an app the Assistant didn't add are the person's own", () => {
  for (const id of ["text", "voice", "background"]) {
    const prompt = buildAgentPrompt({ profile: { id, grants: ["*"] }, commands: createCommandRegistry({}), user: null });
    assert.match(prompt, /Entries in an app that you didn't add were added by the person in its window: they are theirs\. Count and use them; don't flag them/u, id);
  }
});
