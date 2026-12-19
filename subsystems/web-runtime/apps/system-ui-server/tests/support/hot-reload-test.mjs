#!/usr/bin/env node
// Universal hot reload: EVERYTHING in a project can be changed live -- systems, the running entrypoint itself (state
// carried over, rolled back if the new code cannot mount) and helper modules (cascade re-mount).
//   APPMAGE_UID=953 node hot-reload-test.mjs --instance default
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { JustInstanceTransport } from "./JustInstanceTransport.js";
import { ExperienceRuntimeClient } from "./ExperienceRuntimeClient.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../../..");
const args = Object.fromEntries(process.argv.slice(2).reduce((a, x, i, all) => (x.startsWith("--") ? [...a, [x.slice(2), all[i + 1]]] : a), []));
const client = new ExperienceRuntimeClient(new JustInstanceTransport({ instance: args.instance || "default", repoRoot }));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = [];
const check = (name, ok, detail) => { checks.push(!!ok); console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail !== undefined ? " " + JSON.stringify(detail) : ""}`); };
const base = path.join(repoRoot, "subsystems/web-runtime/experience-host/assets/default-project/src");
const ensured = await client.ensureProject();
const put = async (rel, text) => { const dest = `${ensured.path}/${rel}`; await client.makeProjectDir(path.posix.dirname(dest)); await client.writeProjectFile(dest, text); };
const src = async (rel) => readFile(path.join(base, rel), "utf8");
const comic = await src("entrypoints/detective-comic.js");
await put("src/entrypoints/detective-comic.js", comic); await put("src/systems/comic.js", await src("systems/comic.js"));

let session = await client.launch(ensured.path, "detective-comic", "bounded");
await client.waitReady(session.id, { timeoutMs: 30000 });
const call = async (m, a = []) => { const r = await client.invoke(session.id, m, a); return r?.result ?? r?.value ?? r; };
const reload = (id) => client.reload(session.id, id);
const modules = async () => client.listReloadableModules(session.id);
try {
  const listed = await modules();
  check("the entrypoint itself is listed as reloadable", listed.some((m) => m.moduleId === "entrypoints/detective-comic" && m.kind === "entrypoint"), listed.map((m) => `${m.kind}:${m.moduleId}`));
  await call("next"); await sleep(300); await call("inspect", ["glass"]); await call("inspect", ["prints"]);
  const before = await call("getComicState"), statsBefore = await call("getSceneStats");

  await put("src/entrypoints/detective-comic.js", comic.replace('title: "II. The Empty Case"', 'title: "II. The Empty Case (revised live)"'));
  const r1 = await reload("entrypoints/detective-comic"); await sleep(600);
  const after = await call("getComicState"), statsAfter = await call("getSceneStats");
  check("entrypoint reloaded in place (generation advanced)", r1.kind === "entrypoint" && r1.generation === 2, r1);
  check("the player's place and clues survived", after.pageId === "hall" && after.clues.length === 2 && JSON.stringify(after.clues) === JSON.stringify(before.clues), { page: after.pageId, clues: after.clues });
  check("the new code is live", after.title.includes("revised live"), after.title);
  check("the scene was swept clean (nothing stacked: lights, glow layers, nodes, materials, meshes)", statsAfter.lights === statsBefore.lights && statsAfter.effectLayers === statsBefore.effectLayers && statsAfter.nodes === statsBefore.nodes && statsAfter.materials <= statsBefore.materials + 6 && statsAfter.meshes <= statsBefore.meshes * 1.15 + 5, { before: statsBefore, after: statsAfter });

  await put("src/entrypoints/detective-comic.js", comic + "\nthis is not valid javascript (((\n");
  let code = null; try { await reload("entrypoints/detective-comic"); } catch (e) { code = e.code; }
  check("a syntax-broken edit is rejected and nothing changes", code && (await call("getComicState")).title.includes("revised live"), { code });

  await put("src/entrypoints/detective-comic.js", comic.replace("async mount(ctx) {", 'async mount(ctx) {\n    if (!globalThis.__allowMount) throw new Error("boom: mount failed on purpose");'));
  code = null; let details = null; try { await reload("entrypoints/detective-comic"); } catch (e) { code = e.code; details = e.details || e.message; }
  await sleep(400);
  const rolled = await call("getComicState");
  check("an edit whose mount() throws is rolled back to the previous version", code === "ENTRYPOINT_MOUNT_FAILED" && rolled.pageId === "hall" && rolled.clues.length === 2, { code, page: rolled.pageId, clues: rolled.clues.length });

  await put("src/entrypoints/detective-comic.js", comic);
  const r3 = await reload("entrypoints/detective-comic");
  check("restoring the real source reloads cleanly", r3.generation >= 2 && (await call("getComicState")).clues.length === 2, r3);
  await call("setMute", [true]); await reload("entrypoints/detective-comic"); await sleep(300);
  check("settings carried over too (sound stayed muted)", (await call("getAudioState")).muted === true);
  const r4 = await reload("systems/comic");
  check("the per-frame system still hot-reloads too", r4.generation >= 2, r4);
} finally {
  await client.destroy(session.id);
}

// helper-module cascade on a project that uses shared helpers (prefabs, procedural textures)
await put("src/entrypoints/solar-system.js", await src("entrypoints/solar-system.js"));
session = await client.launch(ensured.path, "solar-system", "bounded");
await client.waitReady(session.id, { timeoutMs: 30000 });
try {
  const mods = await modules();
  const helper = mods.find((m) => m.kind === "helper" && m.moduleId === "library/procedural-textures");
  check("helper modules are listed and say they cascade", !!helper && helper.cascades === "entrypoint", helper);
  const r = await reload("library/procedural-textures");
  check("reloading a helper re-mounts the entrypoint so consumers pick it up", r.kind === "entrypoint" && r.cause === "library/procedural-textures", r);
  const ents = await client.sendRequest(session.id, "runtime.listEntities", {});
  check("the solar system is intact after the cascade", Array.isArray(ents) && ents.length >= 7, ents?.length);
  const errors = await client.sendRequest(session.id, "runtime.getErrors", {});
  check("no uncaught runtime errors", !errors?.some((e) => e.code === "RUNTIME_EXCEPTION"), errors?.map((e) => e.code));
} finally {
  await client.destroy(session.id);
}
process.exit(checks.every(Boolean) ? 0 : 1);
