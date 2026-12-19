import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { validateAgentSourceMap } from "../../../../../scripts/lib/check-agent-source-map.mjs";

test("agent guide source maps reject vanished symbols, missing files and symlink escapes", async () => {
  const repository = await mkdtemp(path.join(os.tmpdir(), "agent-source-map-test-"));
  const sourceRoot = path.join(repository, "source");
  const outside = path.join(repository, "outside.js");
  await mkdir(sourceRoot);
  await writeFile(path.join(sourceRoot, "service.js"), "export function getState() { return true; }\n");
  await writeFile(outside, "export function external() {}\n");
  await symlink(outside, path.join(sourceRoot, "escape.js"));
  const manifest = {
    sourceRoots: [{ id: "source", repositoryPath: "source" }],
    topics: [{ id: "agent.test", sources: [{ root: "source", path: "service.js", symbols: ["getState"] }] }]
  };
  assert.deepEqual(await validateAgentSourceMap(manifest, repository), []);
  manifest.topics[0].sources[0].symbols = ["renamedState"];
  assert.match((await validateAgentSourceMap(manifest, repository)).join("\n"), /missing or invalid symbol 'renamedState'/u);
  manifest.topics[0].sources = [
    { root: "source", path: "missing.js", symbols: [] },
    { root: "source", path: "escape.js", symbols: [] }
  ];
  const errors = await validateAgentSourceMap(manifest, repository);
  assert.equal(errors.length, 2);
  assert.match(errors.join("\n"), /missing\.js/u);
  assert.match(errors.join("\n"), /path escapes declared source root/u);
});
