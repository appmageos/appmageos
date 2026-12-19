import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// 2026-09-16 Experience UX/behavior completion pass, item 1: every
// Experience/entrypoint must declare or derive a preferred presentation
// (overlay/bounded/fullscreen). Covers ExperienceRuntimeService's
// _derivePresentation() heuristic, experience.yaml's per-entrypoint
// metadata parsing (_readEntryPointManifest), createSession()'s use of
// both when the caller doesn't explicitly pass surfaceMode, and the new
// listEntryPoints() agent-discovery primitive (item 6/8).

async function makeTempProject({ entrypointsYaml, entrypointIds }) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "appmage-experience-presentation-test-"));
  await fs.mkdir(path.join(tmp, "src", "entrypoints"), { recursive: true });
  for (const id of entrypointIds) {
    await fs.writeFile(path.join(tmp, "src", "entrypoints", `${id}.js`), "window.__appmageEntryPointClass = class {};");
  }
  await fs.writeFile(path.join(tmp, "experience.yaml"), `entrypoints:\n${entrypointsYaml}\n`);
  return tmp;
}

function makeService(appServer) {
  return async () => {
    const { default: ExperienceRuntimeService } = await import("../src/server/services/ExperienceRuntimeService.js");
    return new ExperienceRuntimeService(appServer || { io: { emit() {} }, getService: async () => ({ registerExternalTarget: () => ({ update() {}, unregister() {} }) }) });
  };
}

test("_derivePresentation: an explicit preferredPresentation always wins over category", async () => {
  const { default: ExperienceRuntimeService } = await import("../src/server/services/ExperienceRuntimeService.js");
  const service = Object.create(ExperienceRuntimeService.prototype);
  assert.equal(service._derivePresentation({ preferredPresentation: "fullscreen", category: "object-centric" }), "fullscreen");
});

test("_derivePresentation: category heuristic -- object-centric/explanatory/ambient -> overlay, control-heavy/info-heavy -> bounded, immersive/game/cinematic -> fullscreen", async () => {
  const { default: ExperienceRuntimeService } = await import("../src/server/services/ExperienceRuntimeService.js");
  const service = Object.create(ExperienceRuntimeService.prototype);
  for (const category of ["object-centric", "explanatory", "ambient"]) {
    assert.equal(service._derivePresentation({ category }), "overlay", category);
  }
  for (const category of ["control-heavy", "info-heavy"]) {
    assert.equal(service._derivePresentation({ category }), "bounded", category);
  }
  for (const category of ["immersive", "game", "cinematic"]) {
    assert.equal(service._derivePresentation({ category }), "fullscreen", category);
  }
});

test("_derivePresentation: unknown/undeclared entrypoint falls back to the pre-existing 'bounded' default", async () => {
  const { default: ExperienceRuntimeService } = await import("../src/server/services/ExperienceRuntimeService.js");
  const service = Object.create(ExperienceRuntimeService.prototype);
  assert.equal(service._derivePresentation(null), "bounded");
  assert.equal(service._derivePresentation({}), "bounded");
  assert.equal(service._derivePresentation({ category: "not-a-real-category" }), "bounded");
  // An unrecognized preferredPresentation string is ignored, not trusted blindly.
  assert.equal(service._derivePresentation({ preferredPresentation: "not-a-real-mode" }), "bounded");
});

test("_readEntryPointManifest: supports both the legacy bare-string shorthand and the full metadata object form", async () => {
  const tmp = await makeTempProject({
    entrypointIds: ["legacy", "rich"],
    entrypointsYaml: [
      "  legacy: src/entrypoints/legacy.js",
      "  rich:",
      "    file: src/entrypoints/rich.js",
      "    title: \"Rich Entrypoint\"",
      "    description: \"Has real metadata.\"",
      "    tags: [demo, rich]",
      "    category: immersive",
      "    preferredPresentation: fullscreen",
    ].join("\n"),
  });
  const { default: ExperienceRuntimeService } = await import("../src/server/services/ExperienceRuntimeService.js");
  const service = Object.create(ExperienceRuntimeService.prototype);
  const manifest = await service._readEntryPointManifest(tmp);
  assert.deepEqual(manifest.legacy, { file: "src/entrypoints/legacy.js", title: "legacy" });
  assert.equal(manifest.rich.title, "Rich Entrypoint");
  assert.equal(manifest.rich.preferredPresentation, "fullscreen");
  assert.deepEqual(manifest.rich.tags, ["demo", "rich"]);
  await fs.rm(tmp, { recursive: true, force: true });
});

test("createSession derives surfaceMode from the entrypoint's declared preferredPresentation when the caller doesn't pass one", async () => {
  const tmp = await makeTempProject({
    entrypointIds: ["heart"],
    entrypointsYaml: [
      "  heart:",
      "    file: src/entrypoints/heart.js",
      "    title: \"Heart\"",
      "    category: object-centric",
    ].join("\n"),
  });
  const service = await makeService()();
  const session = await service.createSession({ project: tmp, entrypoint: "heart" });
  assert.equal(session.surfaceMode, "overlay"); // object-centric -> overlay, via category (no explicit preferredPresentation declared)
  await fs.rm(tmp, { recursive: true, force: true });
});

test("createSession: an explicitly-passed surfaceMode always wins over the entrypoint's declared/derived presentation", async () => {
  const tmp = await makeTempProject({
    entrypointIds: ["factory"],
    entrypointsYaml: [
      "  factory:",
      "    file: src/entrypoints/factory.js",
      "    preferredPresentation: bounded",
    ].join("\n"),
  });
  const service = await makeService()();
  const session = await service.createSession({ project: tmp, entrypoint: "factory", surfaceMode: "fullscreen" });
  assert.equal(session.surfaceMode, "fullscreen"); // caller override wins outright, e.g. "open the factory simulator fullscreen"
  await fs.rm(tmp, { recursive: true, force: true });
});

test("createSession rejects an unrecognized explicit surfaceMode with INVALID_PARAMS", async () => {
  const tmp = await makeTempProject({ entrypointIds: ["x"], entrypointsYaml: "  x: src/entrypoints/x.js" });
  const service = await makeService()();
  await assert.rejects(
    service.createSession({ project: tmp, entrypoint: "x", surfaceMode: "not-a-real-mode" }),
    (err) => err.code === "INVALID_PARAMS",
  );
  await fs.rm(tmp, { recursive: true, force: true });
});

test("listEntryPoints returns title/description/tags/category and the resolved presentation for every declared entrypoint", async () => {
  const tmp = await makeTempProject({
    entrypointIds: ["respiratory", "circulatory"],
    entrypointsYaml: [
      "  respiratory:",
      "    file: src/entrypoints/respiratory.js",
      "    title: \"Respiratory System\"",
      "    description: \"Lungs and airflow.\"",
      "    tags: [anatomy, respiratory]",
      "    category: explanatory",
      "  circulatory:",
      "    file: src/entrypoints/circulatory.js",
      "    title: \"Circulatory System\"",
      "    preferredPresentation: overlay",
    ].join("\n"),
  });
  const service = await makeService()();
  const entryPoints = await service.listEntryPoints({ project: tmp });
  const respiratory = entryPoints.find((e) => e.id === "respiratory");
  const circulatory = entryPoints.find((e) => e.id === "circulatory");
  assert.equal(respiratory.title, "Respiratory System");
  assert.deepEqual(respiratory.tags, ["anatomy", "respiratory"]);
  assert.equal(respiratory.presentation, "overlay"); // derived from category "explanatory"
  assert.equal(circulatory.presentation, "overlay"); // explicit preferredPresentation
  await fs.rm(tmp, { recursive: true, force: true });
});

// Changed on purpose (7c9412b6): a person asks for "the solar system", not a project path, so no
// project means their own default project rather than INVALID_PARAMS.
test("listEntryPoints without a project lists the person's default project", async () => {
  const tmp = await makeTempProject({
    entrypointIds: ["solar"],
    entrypointsYaml: ["  solar:", "    file: src/entrypoints/solar.js", "    title: \"Solar System\""].join("\n"),
  });
  const service = await makeService()();
  let asked = 0;
  service.ensureDefaultProject = async () => { asked += 1; return { path: tmp, id: "default", created: false }; };
  const entryPoints = await service.listEntryPoints({});
  assert.equal(asked, 1);
  assert.deepEqual(entryPoints.map((e) => [e.id, e.title]), [["solar", "Solar System"]]);
  await fs.rm(tmp, { recursive: true, force: true });
});
