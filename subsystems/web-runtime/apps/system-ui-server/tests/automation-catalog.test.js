import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { stringify as stringifyYaml } from "yaml";
import AutomationCatalogService, { canonicalJson } from "../src/server/automation/AutomationCatalogService.js";

const digest = content => `sha256:${createHash("sha256").update(content).digest("hex")}`;
const catalogRevision = entries => digest(JSON.stringify(entries.map(entry => ({
  digest: entry.digest, id: entry.id, kind: entry.kind, path: entry.path, version: entry.version
}))));

function action(description, id = "org.appmage.settings.read-theme") {
  return {
    schemaVersion: 1, kind: "action", id, version: "1.0.0",
    owner: { app: "org.appmage.settings", component: "ThemeService" }, maturity: "preview", description,
    inputSchema: { type: "object", properties: { includeAccent: { type: "boolean" } }, additionalProperties: false }, outputSchema: {}, capabilities: ["settings.theme.read"], effect: "read", permissions: ["settings.read"], idempotency: "idempotent",
    retry: { classification: "safe", maxAttempts: 1, backoffMs: 0 },
    timeout: { defaultMs: 1000, maximumMs: 2000 }, preconditions: [],
    verification: [{ kind: "return-schema", description: "Schema matches." }], cancellation: "cooperative",
    redaction: { inputPaths: [], outputPaths: [] }, implementation: { adapter: "service", target: "ThemeService.getState" },
    source: [{ root: "system-ui", path: "ThemeService.js", symbols: [] }], docs: ["theme.md"], tests: ["theme.test.js"]
  };
}

function schedule() {
  return {
    schemaVersion: 1, kind: "schedule", id: "org.appmage.files.daily-sort", version: "1.0.0",
    title: "Daily file sort", description: "Run the user's file sorting routine each morning.", maturity: "draft", enabled: false,
    target: { kind: "routine", id: "org.appmage.files.sort-downloads", parameters: {} },
    trigger: { type: "calendar", expression: "*-*-* 09:00:00", timezone: "Asia/Kolkata" },
    overlapPolicy: "forbid", maximumConcurrentRuns: 1, missedRunPolicy: "skip", maximumCatchUpRuns: 1,
    conditions: { network: "any", power: "any" }, permissions: [], effects: ["local-write"],
    source: [{ root: "system-ui", path: "ScheduleService.js", symbols: [] }], docs: ["automation.md"], tests: ["schedule.test.js"]
  };
}

async function writeLargeCatalog(root, count) {
  await mkdir(root, { recursive: true });
  const entries = [];
  for (let index = 0; index < count; index += 1) {
    const id = `org.appmage.synthetic.action-${String(index).padStart(3, "0")}`;
    const filename = `action-${String(index).padStart(3, "0")}.yaml`;
    const content = stringifyYaml(action(`Synthetic action ${index}`, id), { lineWidth: 0 });
    await writeFile(path.join(root, filename), content, "utf8");
    entries.push({ kind: "action", id, version: "1.0.0", path: filename, digest: digest(content) });
  }
  const manifest = { schemaVersion: 1, namespace: "system", revision: catalogRevision(entries), generatedAt: new Date().toISOString(), artifacts: entries };
  await writeFile(path.join(root, "manifest.yaml"), stringifyYaml(manifest, { lineWidth: 0 }), "utf8");
}

async function writeCatalog(root, namespace, description) {
  await mkdir(root, { recursive: true });
  const artifactContent = stringifyYaml(action(description), { lineWidth: 0 });
  await writeFile(path.join(root, "read-theme.yaml"), artifactContent, "utf8");
  const manifest = {
    schemaVersion: 1,
    namespace,
    revision: catalogRevision([{ kind: "action", id: "org.appmage.settings.read-theme", version: "1.0.0", path: "read-theme.yaml", digest: digest(artifactContent) }]),
    generatedAt: new Date().toISOString(),
    artifacts: [{ kind: "action", id: "org.appmage.settings.read-theme", version: "1.0.0", path: "read-theme.yaml", digest: digest(artifactContent) }]
  };
  await writeFile(path.join(root, "manifest.yaml"), stringifyYaml(manifest, { lineWidth: 0 }), "utf8");
}

test("catalog resolution is explicit or project-user-system precedence with provenance", async () => {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "appmage-automation-test-"));
  const systemRoot = path.join(temporaryRoot, "system");
  const userRoot = path.join(temporaryRoot, "user");
  const projectRoot = path.join(temporaryRoot, "project", "automation");
  await writeCatalog(systemRoot, "system", "System action");
  await writeCatalog(userRoot, "user", "User action");
  await writeCatalog(projectRoot, "project", "Project action");
  const catalog = new AutomationCatalogService(null, {
    systemRoot,
    userRoot,
    projectRootResolver: async () => path.dirname(projectRoot)
  });

  const resolved = await catalog.describe("org.appmage.settings.read-theme");
  assert.equal(resolved.namespace, "project");
  assert.deepEqual(resolved.resolution.shadowed, [
    "user:org.appmage.settings.read-theme",
    "system:org.appmage.settings.read-theme"
  ]);
  const explicit = await catalog.describe("system:org.appmage.settings.read-theme");
  assert.equal(explicit.artifact.description, "System action");
  assert.equal((await catalog.search("theme")).artifacts.length, 3);
});

test("canonical plan JSON is recursively ordered and rejects non-I-JSON Unicode", () => {
  assert.equal(canonicalJson({ z: [{ b: 2, a: 1 }], a: "ok" }), '{"a":"ok","z":[{"a":1,"b":2}]}');
  assert.throws(() => canonicalJson({ value: "\ud800" }), error => error.code === "INVALID_CANONICAL_JSON");
  assert.throws(() => canonicalJson({ "\udc00": true }), error => error.code === "INVALID_CANONICAL_JSON");
});

test("an empty project automation directory falls through to the installed system catalog", async () => {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "appmage-automation-empty-project-test-"));
  const systemRoot = path.join(temporaryRoot, "system");
  const projectRoot = path.join(temporaryRoot, "project");
  await writeCatalog(systemRoot, "system", "System fallback");
  await mkdir(path.join(projectRoot, "automation"), { recursive: true });
  const catalog = new AutomationCatalogService(null, {
    systemRoot,
    userRoot: path.join(temporaryRoot, "missing-user"),
    projectRootResolver: async () => projectRoot
  });

  const listed = await catalog.list();
  assert.equal(listed.total, 1);
  assert.equal(listed.artifacts[0].namespace, "system");
  assert.deepEqual(listed.warnings.map(warning => warning.namespace).sort(), ["project", "user"]);
});

test("catalog rejects digest drift and symlinks escaping the declared root", async () => {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "appmage-automation-test-"));
  const systemRoot = path.join(temporaryRoot, "system");
  await writeCatalog(systemRoot, "system", "Original");
  await writeFile(path.join(systemRoot, "read-theme.yaml"), stringifyYaml(action("Tampered")), "utf8");
  const catalog = new AutomationCatalogService(null, { systemRoot, userRoot: path.join(temporaryRoot, "missing"), uid: 1000 });
  await assert.rejects(catalog.describe("system:org.appmage.settings.read-theme"), error => error.code === "DIGEST_MISMATCH");

  const outside = path.join(temporaryRoot, "outside.yaml");
  await writeFile(outside, stringifyYaml(action("Outside")), "utf8");
  await symlink(outside, path.join(systemRoot, "escape.yaml"));
  const escapedContent = await (await import("node:fs/promises")).readFile(outside, "utf8");
  const manifest = {
    schemaVersion: 1, namespace: "system", generatedAt: new Date().toISOString(),
    artifacts: [{ kind: "action", id: "org.appmage.settings.read-theme", version: "1.0.0", path: "escape.yaml", digest: digest(escapedContent) }]
  };
  manifest.revision = catalogRevision(manifest.artifacts);
  await writeFile(path.join(systemRoot, "manifest.yaml"), stringifyYaml(manifest), "utf8");
  await assert.rejects(catalog.describe("system:org.appmage.settings.read-theme"), error => error.code === "PATH_OUTSIDE_CATALOG");
});

test("catalog publishes machine-readable JSON Schema contracts", async () => {
  const service = new AutomationCatalogService(null, { systemRoot: "/nonexistent" });
  const catalog = service.schemas("action");
  assert.equal(catalog.dialect, "https://json-schema.org/draft/2020-12/schema");
  assert.ok(catalog.schemas.action.definitions.action.properties.implementation);
  assert.throws(() => service.schemas("unknown"), error => error.code === "SCHEMA_NOT_FOUND");
});

test("schedules use the same digest-bound discovery path but cannot be planned as jobs", async () => {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "appmage-automation-schedule-test-"));
  const systemRoot = path.join(temporaryRoot, "system");
  await mkdir(systemRoot, { recursive: true });
  const content = stringifyYaml(schedule(), { lineWidth: 0 });
  await writeFile(path.join(systemRoot, "daily-sort.yaml"), content, "utf8");
  const entries = [{ kind: "schedule", id: schedule().id, version: "1.0.0", path: "daily-sort.yaml", digest: digest(content) }];
  await writeFile(path.join(systemRoot, "manifest.yaml"), stringifyYaml({
    schemaVersion: 1, namespace: "system", revision: catalogRevision(entries), generatedAt: new Date().toISOString(), artifacts: entries
  }), "utf8");
  const catalog = new AutomationCatalogService(null, { systemRoot, userRoot: path.join(temporaryRoot, "missing") });
  const listed = await catalog.list({ namespace: "system", kind: "schedule" });
  assert.equal(listed.artifacts[0].kind, "schedule");
  assert.deepEqual(listed.artifacts[0].effects, ["local-write"]);
  assert.equal((await catalog.describe("system:org.appmage.files.daily-sort")).artifact.enabled, false);
  await assert.rejects(catalog.plan("system:org.appmage.files.daily-sort"), error => error.code === "SCHEDULE_PLANNING_UNAVAILABLE");
});

test("catalog creates deterministic digest-bound action plans without execution", async () => {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "appmage-automation-plan-test-"));
  const systemRoot = path.join(temporaryRoot, "system");
  await writeCatalog(systemRoot, "system", "Read theme");
  const catalog = new AutomationCatalogService(null, { systemRoot, userRoot: path.join(temporaryRoot, "missing") });
  const environment = { capabilities: ["settings.theme.read"], targetFingerprint: "surface:settings:generation:4", nowMs: 1_800_000_000_000 };
  const first = await catalog.plan("system:org.appmage.settings.read-theme", { includeAccent: true }, environment);
  const second = await catalog.plan("system:org.appmage.settings.read-theme", { includeAccent: true }, environment);
  assert.deepEqual(first, second);
  assert.equal(first.subject.kind, "action");
  assert.equal(first.actions[0].digest, (await catalog.describe("system:org.appmage.settings.read-theme")).digest);
  assert.deepEqual(first.effects, ["read"]);
  assert.deepEqual(first.permissions, ["settings.read"]);
  assert.equal(first.maximumCalls, 1);
  assert.equal(first.executionContext.uid, process.getuid());
  assert.match(first.digest, /^sha256:[a-f0-9]{64}$/u);
  await assert.rejects(
    catalog.plan("system:org.appmage.settings.read-theme", { unexpected: true }, environment),
    error => error.code === "PARAMETER_VALIDATION_FAILED"
  );
  await assert.rejects(
    catalog.plan("system:org.appmage.settings.read-theme", {}, { capabilities: [] }),
    error => error.code === "CAPABILITY_UNAVAILABLE" && error.details.missingCapabilities[0] === "settings.theme.read"
  );
});

test("catalog keeps 137 actions paginated and token-bounded while retaining complete lookup", async () => {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "appmage-automation-scale-test-"));
  const systemRoot = path.join(temporaryRoot, "system");
  await writeLargeCatalog(systemRoot, 137);
  const catalog = new AutomationCatalogService(null, { systemRoot, userRoot: path.join(temporaryRoot, "missing") });
  const first = await catalog.list({ namespace: "system" });
  assert.equal(first.artifacts.length, 10);
  assert.equal(first.total, 137);
  assert.equal(typeof first.nextCursor, "string");
  assert.ok(JSON.stringify(first).length < 16_000);
  assert.equal(Object.hasOwn(first.artifacts[0], "artifact"), false);

  const ids = [];
  let cursor = null;
  do {
    const page = await catalog.list({ namespace: "system", limit: 17, ...(cursor ? { cursor } : {}) });
    ids.push(...page.artifacts.map(item => item.id));
    cursor = page.nextCursor;
  } while (cursor);
  assert.equal(ids.length, 137);
  assert.equal(new Set(ids).size, 137);
  const exact = await catalog.describe("system:org.appmage.synthetic.action-136");
  assert.equal(exact.artifact.description, "Synthetic action 136");
  const searched = await catalog.search("action 136", { namespace: "system", limit: 5 });
  assert.deepEqual(searched.artifacts.map(item => item.id), ["org.appmage.synthetic.action-136"]);
  await assert.rejects(catalog.list({ cursor: "not-a-cursor" }), error => error.code === "INVALID_CURSOR");
});
