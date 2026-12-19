#!/usr/bin/env node
// Canonical Experience end-to-end acceptance harness (Phase 5 item 1).
//
// Turns the manual factory-conveyor workflow (proven live on a test laptop,
// 2026-09-15/16) into a repeatable regression test that exercises ONLY
// the same stable public APIs a future agent integration will use:
// ExperienceRuntimeRpc.getCapabilities/ensureDefaultProject/createSession/
// sendRequest/reloadModule/destroySession, AssetEngineRpc.search/resolve/
// download, and plain project-filesystem writes. No experience_eval, no
// raw WebView eval, no private native shortcut.
//
// Creates a FRESH, isolated temporary project each run (a timestamped
// subdirectory under the editable projects root) rather than depending on
// an already-existing demo -- factory-conveyor is kept only as a
// deterministic FIXTURE (tests/support/fixtures/factory-conveyor/),
// copied into that isolated workspace, not reused in place.
//
// Usage: node tests/support/experience-acceptance.mjs --instance <name>
//   (defaults to the one test-laptop instance this has been run against)
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { JustInstanceTransport } from "./JustInstanceTransport.js";
import { ExperienceRuntimeClient } from "./ExperienceRuntimeClient.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../../../../..");
const fixtureRoot = path.join(__dirname, "fixtures", "factory-conveyor");

const instance = process.argv.includes("--instance")
  ? process.argv[process.argv.indexOf("--instance") + 1]
  : "default";

let passed = 0, failed = 0;
async function step(name, fn) {
  const start = Date.now();
  try {
    await fn();
    passed++;
    console.log(`  ok  (${Date.now() - start}ms)  ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL (${Date.now() - start}ms)  ${name}\n       ${err.code ? `[${err.code}] ` : ""}${err.message}`);
  }
}

async function main() {
  const transport = new JustInstanceTransport({ instance, repoRoot });
  const client = new ExperienceRuntimeClient(transport);
  const runId = `acceptance-${Date.now()}`;

  console.log(`Experience acceptance harness -- instance=${instance} run=${runId}`);

  // ---- discover ----
  let caps;
  await step("static discovery: getCapabilities() works before any session exists", async () => {
    caps = await client.discoverExperience();
    if (!caps.sdkVersion || !caps.moduleAbiVersion) throw new Error("missing version fields");
    if (!Array.isArray(caps.library.systems) || caps.library.systems.length === 0) throw new Error("empty library.systems");
    if (!caps.surface.supportedModes.includes("overlay")) throw new Error("surface.supportedModes missing overlay");
  });

  // ---- create/edit project (fresh, isolated) ----
  let projectsRoot, projectPath;
  await step("ensureProject() returns the real editable projects root", async () => {
    const ensured = await client.ensureProject();
    projectsRoot = path.posix.dirname(ensured.path); // .../projects
    projectPath = `${projectsRoot}/${runId}`;
  });

  await step("copy the factory-conveyor fixture into an isolated temp project workspace", async () => {
    await client.makeProjectDir(`${projectPath}/src/entrypoints`);
    await client.makeProjectDir(`${projectPath}/src/systems`);
    const entrypointSrc = await readFile(path.join(fixtureRoot, "src/entrypoints/factory-conveyor.js"), "utf8");
    const systemSrc = await readFile(path.join(fixtureRoot, "src/systems/conveyor.js"), "utf8");
    await client.writeProjectFile(`${projectPath}/src/entrypoints/factory-conveyor.js`, entrypointSrc);
    await client.writeProjectFile(`${projectPath}/src/systems/conveyor.js`, systemSrc);
  });

  // ---- launch / READY ----
  let sessionId;
  await step("createSession + waitReady on the fresh isolated project", async () => {
    const session = await client.launch(projectPath, "factory-conveyor", "bounded");
    sessionId = session.id;
    const ready = await client.waitReady(sessionId, { timeoutMs: 10000 });
    if (ready.status !== "READY") throw new Error(`session did not reach READY (status: ${ready.status})`);
  });

  try {
    // ---- inspect ----
    await step("inspect: structural world state shows real entities/systems, no screenshot needed", async () => {
      const world = await client.getWorldState(sessionId);
      if (world.entityCount < 6) throw new Error(`expected at least 6 entities (stations/labels/ground), got ${world.entityCount}`);
      if (!world.systems.includes("ConveyorSystem") || !world.systems.includes("PathMotionSystem")) throw new Error(`missing systems: ${world.systems}`);
    });

    // ---- mutate live ----
    await step("mutate live: setConveyorSpeed changes structural state without a source edit", async () => {
      const before = await client.invoke(sessionId, "getConveyorState");
      await client.invoke(sessionId, "setConveyorSpeed", [0.3]);
      const after = await client.invoke(sessionId, "getConveyorState");
      if (after.speed !== 0.3) throw new Error(`expected speed 0.3, got ${after.speed}`);
      if (before.speed === after.speed && before.speed === 0.3) throw new Error("speed didn't actually change (test fixture bug)");
    });

    // ---- source change + hot reload ----
    await step("source change + hot reload: edited module takes effect, state preserved, no duplication", async () => {
      const before = await client.getWorldState(sessionId);
      const boxIdsBefore = before.entities.filter((e) => e.id.startsWith("box-")).map((e) => e.id);

      const original = await readFile(path.join(fixtureRoot, "src/systems/conveyor.js"), "utf8");
      const marker = "__acceptance_marker__";
      if (original.includes(marker)) throw new Error("fixture already contains the reload marker (stale state)");
      // Inject into getState()'s existing return object -- ConveyorSystem
      // has no capability registration of its own (that's the entrypoint's
      // job, and entrypoints are NOT reloadable), so the observable proof
      // an edit took effect has to be a field on a value an EXISTING
      // capability (getConveyorState, registered once at mount) already
      // returns from this reloadable module's live state.
      const edited = original.replace(
        "currentlyProcessedId: this.currentlyProcessedId,",
        `currentlyProcessedId: this.currentlyProcessedId,\n          ${marker}: "reloaded-ok",`,
      );
      if (edited === original) throw new Error("edit did not apply -- fixture source shape changed, update this harness");
      await client.writeProjectFile(`${projectPath}/src/systems/conveyor.js`, edited);

      const result = await client.reload(sessionId, "systems/conveyor");
      if (!result.stateRestored) throw new Error(`expected stateRestored:true, got ${JSON.stringify(result)}`);
      if (result.generation !== result.previousGeneration + 1) throw new Error("generation did not increment by exactly 1");

      const state = await client.invoke(sessionId, "getConveyorState");
      if (state[marker] !== "reloaded-ok") throw new Error("new field from the edited source did not become active");

      const after = await client.getWorldState(sessionId);
      const boxIdsAfter = after.entities.filter((e) => e.id.startsWith("box-")).map((e) => e.id);
      const stillThere = boxIdsBefore.filter((id) => boxIdsAfter.includes(id));
      if (boxIdsBefore.length > 0 && stillThere.length === 0) throw new Error("all pre-reload boxes vanished -- state was not actually preserved");
      const duplicates = new Set(boxIdsAfter).size !== boxIdsAfter.length;
      if (duplicates) throw new Error("duplicate entity ids after reload");
    });

    // ---- asset resolution ----
    await step("Asset Engine: search -> resolve -> download -> cache reuse (real network, no fixture)", async () => {
      const results = await client.searchAssets({ text: "concrete floor", type: "texture", limit: 3 });
      if (!Array.isArray(results) || results.length === 0) throw new Error("no search results -- offline or provider unavailable, not necessarily a bug, but this run can't proceed");
      const assetId = results[0].id;
      const resolved = await client.resolveAsset(assetId);
      if (!resolved.downloadUrl) throw new Error("resolve() returned no downloadUrl");
      const first = await client.downloadAsset(assetId);
      const second = await client.downloadAsset(assetId);
      if (!second.alreadyCached) throw new Error("second download of the same asset did not report alreadyCached:true");
      if (first.contentHash !== second.contentHash) throw new Error("contentHash differs between the two downloads of the same asset");
    });

    // ---- surface transition ----
    await step("surface transition: bounded -> fullscreen -> bounded, session/state unchanged throughout", async () => {
      const beforeSid = sessionId, beforeGen = (await client.getSession(sessionId)).runtimeGeneration;
      const r1 = await client.setSurface(sessionId, "setSurfaceMode", ["fullscreen"]);
      if (!r1.ok || r1.mode !== "fullscreen") throw new Error(`fullscreen transition failed: ${JSON.stringify(r1)}`);
      const mid = await client.getSession(sessionId);
      if (mid.id !== beforeSid || mid.runtimeGeneration !== beforeGen || mid.status !== "READY") throw new Error("session identity/state changed across a live surface transition");
      const r2 = await client.setSurface(sessionId, "setSurfaceMode", ["bounded"]);
      if (!r2.ok || r2.mode !== "bounded") throw new Error(`bounded transition failed: ${JSON.stringify(r2)}`);
    });

    // ---- error handling ----
    await step("error handling: invalid capability/entity return structured errors, session stays usable", async () => {
      let sawCapabilityError = false, sawEntityError = false;
      try { await client.invoke(sessionId, "this_capability_does_not_exist"); } catch (err) { sawCapabilityError = err.code === "CAPABILITY_NOT_FOUND"; }
      try { await client.getEntity(sessionId, "no-such-entity"); } catch (err) { sawEntityError = err.code === "ENTITY_NOT_FOUND"; }
      if (!sawCapabilityError) throw new Error("expected CAPABILITY_NOT_FOUND for an unknown capability");
      if (!sawEntityError) throw new Error("expected ENTITY_NOT_FOUND for an unknown entity");
      const status = await client.getStatus(sessionId); // session must still respond normally after both errors
      if (!status.running) throw new Error("session stopped responding normally after structured errors");
    });
  } finally {
    // ---- destroy (always, even on failure) ----
    await step("destroy: session removed, WebProcess count returns to baseline", async () => {
      const before = Number(await transport.run("ps aux | grep -c '[W]ebKitWebProcess'"));
      await client.destroy(sessionId);
      await new Promise((r) => setTimeout(r, 1200));
      const after = Number(await transport.run("ps aux | grep -c '[W]ebKitWebProcess'"));
      if (after >= before) throw new Error(`WebProcess count did not drop after destroy (before=${before}, after=${after})`);
      const sessions = await client.listSessions();
      if (sessions.some((s) => s.id === sessionId)) throw new Error("destroyed session still present in listSessions()");
    });
    // Isolated temp project workspace cleanup -- always, even on failure,
    // so a repeated run of this harness doesn't accumulate directories.
    await step("cleanup: remove the isolated temp project workspace", async () => {
      await transport.run(`rm -rf ${JSON.stringify(projectPath)}`);
    });
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error("Harness crashed:", err);
  process.exitCode = 1;
});
