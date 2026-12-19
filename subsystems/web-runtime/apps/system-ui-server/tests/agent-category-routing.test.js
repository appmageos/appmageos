import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { topLevelCommandNames, unroutedAgentCategories } from "../../../../../scripts/lib/check-agent-category-routing.mjs";
import { agentSource } from "../../../../../scripts/lib/agent-catalogue-sources.mjs";

test("agent knowledge routes every declared top-level os-cfg category", async () => {
  const cli = await agentSource("cli");
  const manifest = JSON.parse(await readFile(new URL("../../../../../project/docs/ai-agent/manifest.json", import.meta.url), "utf8"));
  assert.ok(topLevelCommandNames(cli).has("reload"));
  assert.deepEqual(unroutedAgentCategories(cli, manifest.topics), []);
  const withoutReload = manifest.topics.map(topic => ({ ...topic, osCfg: topic.osCfg.filter(category => category !== "reload") }));
  assert.deepEqual(unroutedAgentCategories(cli, withoutReload), ["reload"]);
  assert.deepEqual(unroutedAgentCategories({ commands: [{ path: "new-category list" }] }, manifest.topics), ["new-category"]);
});
