import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// The real, repo-committed default-project template (not a synthetic
// fixture) -- these tests deliberately exercise the REAL experience.yaml
// this pass just wrote, to catch drift between the two, not just the
// parsing logic in isolation.
const realAssetsRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../experience-host/assets");

// 2026-09-16 Experience UX/behavior completion pass, item 5/6: an
// Experience is a persistent project, not merely a runtime session.
// ensureDefaultProject() must register its clone with the EXISTING
// Projects workspace system (never a new Experience-specific search
// system) and leave behind an agent-searchable entrypoints document, so
// "show me X again" resolves via the projects tool's existing
// workspaces/document_search operations.

async function withTempXdgDataHome(fn) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "appmage-experience-identity-test-"));
  const previous = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = tmp;
  try {
    return await fn(tmp);
  } finally {
    if (previous === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = previous;
    await fs.rm(tmp, { recursive: true, force: true });
  }
}

test("ensureDefaultProject registers the clone with ProjectWorkspaceService (best-effort, via the existing Projects architecture)", async () => {
  await withTempXdgDataHome(async () => {
    const { default: ExperienceRuntimeService } = await import("../src/server/services/ExperienceRuntimeService.js");
    const registerCalls = [];
    const projectWorkspaceService = { registerWorkspace: async (input, options) => { registerCalls.push({ input, options }); return { ...input }; } };
    const appServer = { io: { emit() {} }, getService: async (name) => (name === "ProjectWorkspaceService" ? projectWorkspaceService : { registerExternalTarget: () => ({ update() {}, unregister() {} }) }) };
    const service = new ExperienceRuntimeService(appServer, { experienceAssetsRoot: realAssetsRoot });

    const result = await service.ensureDefaultProject();
    assert.equal(result.created, true);
    assert.equal(registerCalls.length, 1);
    assert.equal(registerCalls[0].input.id, "experience-default");
    assert.equal(registerCalls[0].input.root, result.path);
    assert.equal(registerCalls[0].options.activate, false); // never silently steals the user's active Projects workspace
  });
});

test("ensureDefaultProject writes docs/entrypoints.md with real frontmatter (title/description/tags) covering every declared entrypoint", async () => {
  await withTempXdgDataHome(async () => {
    const { default: ExperienceRuntimeService } = await import("../src/server/services/ExperienceRuntimeService.js");
    const appServer = { io: { emit() {} }, getService: async (name) => (name === "ProjectWorkspaceService" ? { registerWorkspace: async () => ({}) } : { registerExternalTarget: () => ({ update() {}, unregister() {} }) }) };
    const service = new ExperienceRuntimeService(appServer, { experienceAssetsRoot: realAssetsRoot });

    const result = await service.ensureDefaultProject();
    const doc = await fs.readFile(path.join(result.path, "docs", "entrypoints.md"), "utf8");
    assert.match(doc, /^---\n/);
    assert.match(doc, /title: Default Environment -- Entrypoints/);
    assert.match(doc, /## solar-system -- Solar System/);
    assert.match(doc, /- presentation: fullscreen/);
    assert.match(doc, /## outdoor-scene -- Outdoor Scene/);
    assert.match(doc, /- presentation: overlay/);
  });
});

test("ensureDefaultProject does not fail project creation if ProjectWorkspaceService registration throws (non-fatal, best-effort)", async () => {
  await withTempXdgDataHome(async () => {
    const { default: ExperienceRuntimeService } = await import("../src/server/services/ExperienceRuntimeService.js");
    const appServer = { io: { emit() {} }, getService: async (name) => { if (name === "ProjectWorkspaceService") throw new Error("Projects service unavailable"); return { registerExternalTarget: () => ({ update() {}, unregister() {} }) }; } };
    const service = new ExperienceRuntimeService(appServer, { experienceAssetsRoot: realAssetsRoot });

    const result = await service.ensureDefaultProject();
    assert.equal(result.created, true); // project creation itself must succeed regardless
  });
});

test("ensureDefaultProject is idempotent: a second call does not re-register or re-write the document", async () => {
  await withTempXdgDataHome(async () => {
    const { default: ExperienceRuntimeService } = await import("../src/server/services/ExperienceRuntimeService.js");
    const registerCalls = [];
    const projectWorkspaceService = { registerWorkspace: async (input, options) => { registerCalls.push({ input, options }); return { ...input }; } };
    const appServer = { io: { emit() {} }, getService: async (name) => (name === "ProjectWorkspaceService" ? projectWorkspaceService : { registerExternalTarget: () => ({ update() {}, unregister() {} }) }) };
    const service = new ExperienceRuntimeService(appServer, { experienceAssetsRoot: realAssetsRoot });

    await service.ensureDefaultProject();
    const second = await service.ensureDefaultProject();
    assert.equal(second.created, false);
    assert.equal(registerCalls.length, 1); // only the first, real creation registers
  });
});
