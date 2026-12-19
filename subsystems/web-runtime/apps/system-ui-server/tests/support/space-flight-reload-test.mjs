#!/usr/bin/env node
// Live hot-reload acceptance for the space-flight overlay: edit the flight system's source on disk, reload it
// into the RUNNING session, and prove (a) the new behaviour takes effect, (b) game state survives, (c) a broken
// edit is rejected and the previous generation keeps running.
//   APPMAGE_UID=953 node space-flight-reload-test.mjs --instance default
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
const check = (name, ok, detail) => { checks.push({ name, ok: !!ok }); console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail !== undefined ? " " + JSON.stringify(detail) : ""}`); };
const base = path.join(repoRoot, "subsystems/web-runtime/experience-host/assets/default-project/src");
const flightSrc = await readFile(path.join(base, "systems/flight.js"), "utf8");

const ensured = await client.ensureProject();
const put = async (rel, text) => { const dest = `${ensured.path}/${rel}`; await client.makeProjectDir(path.posix.dirname(dest)); await client.writeProjectFile(dest, text); };
await put("src/entrypoints/space-flight.js", await readFile(path.join(base, "entrypoints/space-flight.js"), "utf8"));
await put("src/systems/flight.js", flightSrc);
const session = await client.launch(ensured.path, "space-flight", "overlay");
await client.waitReady(session.id, { timeoutMs: 30000 });
const call = async (m, a = []) => { const r = await client.invoke(session.id, m, a); return r?.result ?? r?.value ?? r; };
const generation = async () => (await client.listReloadableModules(session.id)).find((m) => m.moduleId === "systems/flight")?.generation;
try {
  const g1 = await generation();
  check("flight system is registered as reloadable", g1 >= 1, { generation: g1 });
  await call("simulateKey", [" ", true]); await sleep(900); await call("simulateKey", [" ", false]);
  await sleep(2500);
  const before = await call("getFlightState");
  check("overlay session is in exclusive keyboard mode", before.overlay === true && before.inputMode === "exclusive");

  // (a) faster ship via a live source edit
  const tuned = flightSrc.replace("(30 + f.throttle * 90)", "(100 + f.throttle * 90)"); // raise the cruise speed
  if (tuned === flightSrc) throw new Error("test could not find the cruise-speed expression in systems/flight.js");
  await put("src/systems/flight.js", tuned);
  const r1 = await client.reload(session.id, "systems/flight");
  check("reload applied (generation advanced, state restored)", r1.generation === g1 + 1 && r1.stateRestored === true, r1);
  await sleep(3500);
  const after = await call("getFlightState");
  check("new tuning takes effect in the running game", after.speed > before.speed + 40, { from: Math.round(before.speed), to: Math.round(after.speed) });
  check("game state survived the reload", after.shots === before.shots && after.rocks === before.rocks, { shots: after.shots, rocks: after.rocks });

  // (c) broken edit is rejected, game keeps running on the previous generation
  await put("src/systems/flight.js", flightSrc + "\nthis is not valid javascript (((\n");
  let rejected = false;
  try { await client.reload(session.id, "systems/flight"); } catch (err) { rejected = true; }
  check("a broken edit is rejected", rejected);
  const z0 = (await call("getFlightState")).position[2]; await sleep(800); const z1 = (await call("getFlightState")).position[2];
  check("game keeps flying on the previous generation", z1 > z0 && (await generation()) === g1 + 1, { generation: await generation() });

  // restore the real source
  await put("src/systems/flight.js", flightSrc);
  const r3 = await client.reload(session.id, "systems/flight");
  check("restoring the source reloads cleanly", r3.generation === g1 + 2, r3);
  const errors = await client.sendRequest(session.id, "runtime.getErrors", {});
  check("no uncaught runtime errors from reloads", !errors?.some((e) => e.code === "RUNTIME_EXCEPTION"), errors);
} finally {
  await client.destroy(session.id);
}
process.exit(checks.every((c) => c.ok) ? 0 : 1);
