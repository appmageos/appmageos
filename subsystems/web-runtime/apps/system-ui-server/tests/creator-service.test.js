import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import CreatorService from "../src/server/creator/CreatorService.js";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../..");
const coveragePath = path.join(repositoryRoot, "project/creator/coverage.yaml");

test("creator service exposes truthful bounded inventory and release blockers", async () => {
  const service = new CreatorService(null, { coveragePath });
  const capabilities = service.capabilities();
  assert.equal(capabilities.discovery, true);
  assert.equal(capabilities.scaffold, false);
  assert.equal(capabilities.shareSubmit, false);
  const inventory = await service.inventory({ kind: "web-app", limit: 2 });
  assert.ok(inventory.artifactKinds.every(item => item.kind === "web-app"));
  assert.ok(inventory.jobs.every(job => job.artifactKind === "web-app"));
  assert.ok(inventory.jobs.length <= 2);
  const doctor = await service.doctor();
  assert.equal(doctor.ok, false);
  assert.equal(doctor.blockers.length, 9);
  assert.ok(doctor.blockers.some(blocker => blocker.id === "creator.app.scaffold" && blocker.missingEvidence.includes("action")));
});

test("creator service publishes all machine-readable schemas", () => {
  const service = new CreatorService(null, { coveragePath });
  const schemas = service.schemas();
  assert.deepEqual(Object.keys(schemas.schemas).sort(), ["asset", "context", "coverage", "package", "project", "provenance"]);
  assert.equal(schemas.dialect, "https://json-schema.org/draft/2020-12/schema");
});

test("creator context packs are bounded, digest-bound, project-aware, and honest about blockers", async () => {
  const services = {
    ProjectWorkspaceService: {
      listWorkspaces: async () => ({ activeProject: "racing", projects: [{ id: "racing", kind: "managed" }] }),
      readTask: async (projectId, taskId) => ({ metadata: { id: taskId }, projectId })
    },
    AutomationCatalogService: {
      list: async () => ({ artifacts: [
        { reference: "system:experience.launch", namespace: "system", id: "experience.launch", description: "Launch an Experience", owner: { app: "org.appmage.experience" } },
        { reference: "system:org.appmage.window.list", namespace: "system", id: "org.appmage.window.list", description: "List windows", owner: { app: "org.appmage.desktop" } }
      ] })
    }
  };
  const service = new CreatorService({ getService: async name => services[name] }, { coveragePath });
  const context = await service.context({ phase: "build", taskId: "TASK-1", artifactKind: "browser-game" });
  assert.equal(context.projectId, "racing");
  assert.equal(context.taskId, "TASK-1");
  assert.deepEqual(context.allowedActions, ["system:experience.launch"]);
  assert.ok(context.blockers.some(blocker => blocker.code === "creator.game.scaffold"));
  assert.match(context.digest, /^sha256:[a-f0-9]{64}$/u);
  assert.ok(JSON.stringify(context).length < 16 * 1024);
  assert.equal((await service.context({ phase: "build", taskId: "TASK-1", artifactKind: "browser-game" })).digest, context.digest);
});

test("creator context fails closed for missing projects and invalid phases", async () => {
  const service = new CreatorService({ getService: async () => ({ listWorkspaces: async () => ({ activeProject: null, projects: [] }) }) }, { coveragePath });
  await assert.rejects(service.context({ phase: "build" }), error => error.code === "NO_ACTIVE_PROJECT");
  await assert.rejects(service.context({ phase: "improvise" }), error => error.code === "INVALID_CREATOR_PHASE");
});
