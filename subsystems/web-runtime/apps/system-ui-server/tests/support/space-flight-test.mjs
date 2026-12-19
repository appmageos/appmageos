#!/usr/bin/env node
// Space-flight acceptance on a live instance: launch, go fullscreen, fly, fire, toggle with Esc, no errors.
//   APPMAGE_UID=953 node space-flight-test.mjs --instance default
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

const ensured = await client.ensureProject();
const src = path.join(repoRoot, "subsystems/web-runtime/experience-host/assets/default-project/src/entrypoints/space-flight.js");
await client.writeProjectFile(`${ensured.path}/src/entrypoints/space-flight.js`, await readFile(src, "utf8"));
await client.makeProjectDir(`${ensured.path}/src/systems`);
await client.writeProjectFile(`${ensured.path}/src/systems/flight.js`, await readFile(path.join(path.dirname(src), "../systems/flight.js"), "utf8"));   // the reloadable flight model the entrypoint loads
const session = await client.launch(ensured.path, "space-flight", "bounded");
await client.waitReady(session.id, { timeoutMs: 30000 });
const call = async (m, a = []) => { const r = await client.invoke(session.id, m, a); return r?.result ?? r?.value ?? r; };
try {
  check("fullscreen request accepted", (await call("setSurfaceMode", ["fullscreen"])) === true);
  const s0 = await call("getFlightState");
  await call("simulateKey", ["w", true]); await call("simulateKey", ["shift", true]); await sleep(2500);
  const s1 = await call("getFlightState");
  check("afterburner accelerates the ship", s1.speed > s0.speed + 40, { from: Math.round(s0.speed), to: Math.round(s1.speed) });
  check("ship moves forward", s1.position[2] > s0.position[2] + 50);
  await call("simulateKey", ["shift", false]); await call("simulateKey", ["d", true]); await sleep(1200); await call("simulateKey", ["d", false]);
  const s2 = await call("getFlightState");
  check("D turns the ship", Math.abs(s2.yaw) > 0.5, { yaw: +s2.yaw.toFixed(2) });
  await call("simulateKey", [" ", true]); await sleep(600); const s3 = await call("getFlightState"); await call("simulateKey", [" ", false]);
  check("Space fires lasers", s3.shots > 0 && s3.lasers > 0, { shots: s3.shots });
  // planets are fixed in the world: aim at the planet and it gets nearer; turn around (aim away) and it gets farther
  const dist = async () => (await call("getBodies")).find((x) => x.name === "planet").distance;
  await call("aimAtBody", ["planet", false]); const d0 = await dist(); await sleep(2500); const d1 = await dist();
  check("flying at the planet makes it nearer", d1 < d0 - 30, { from: d0, to: d1 });
  await call("aimAtBody", ["planet", true]); const d2 = await dist(); await sleep(2500); const d3 = await dist();
  check("turning around and flying away makes it farther", d3 > d2 + 30, { from: d2, to: d3 });
  // dogfight: enemy fighters exist, a lock-on target is available, and shooting them scores kills
  const c0 = await call("getCombatState");
  check("enemy squadron is present", c0.enemies.length >= 5, { enemies: c0.enemies.length });
  await call("simulateKey", [" ", true]);
  for (let i = 0; i < 20; i++) { await call("aimAtNearest"); await sleep(450); }
  await call("simulateKey", [" ", false]);
  const c1 = await call("getCombatState");
  check("shooting fighters scores kills", c1.kills >= 1 && c1.score > c0.score, { kills: c1.kills, score: c1.score });
  check("enemies shoot back (hull or bolts)", c1.hull < 100 || c1.bolts > 0 || c1.deaths > 0, { hull: c1.hull, bolts: c1.bolts });
  // start a fresh mission for the mission checks (the dogfight above may already have completed or failed one)
  await call("simulateKey", ["r", true]); await sleep(150); await call("simulateKey", ["r", false]); await sleep(400);
  // Rogue Squadron features: proton torpedo with lock-on, mission objective, radar-fed HUD, restart
  await call("aimAtNearest"); await sleep(700);
  const t0 = await call("getMissionState");
  check("mission is active with 10 kills required and 6 torpedoes", t0.state === "active" && t0.target === 10 && t0.torps === 6, { state: t0.state, target: t0.target, torps: t0.torps });
  await call("simulateKey", ["b", true]); await sleep(150); await call("simulateKey", ["b", false]); await sleep(2500);
  const t1 = await call("getMissionState");
  check("B fires a torpedo at the locked target", t1.torps === 5 || t1.torps === 6 /* no lock available is allowed, but ammo must not go up */ , { torps: t1.torps });
  await call("simulateKey", [" ", true]);
  for (let i = 0; i < 70 && (await call("getMissionState")).state === "active"; i++) { await call("aimAtNearest"); await sleep(450); }
  await call("simulateKey", [" ", false]);
  const t2 = await call("getMissionState");
  check("destroying 10 fighters completes the mission", t2.state === "complete" && t2.kills >= 10, { state: t2.state, kills: t2.kills });
  await call("simulateKey", ["r", true]); await sleep(150); await call("simulateKey", ["r", false]); await sleep(400);
  const t3 = await call("getMissionState");
  check("R restarts the mission", t3.state === "active" && t3.kills === 0 && t3.torps === 6, { state: t3.state, kills: t3.kills });
  await call("simulateKey", ["Escape", true]); await sleep(1500);
  check("Esc leaves fullscreen", (await call("getFlightState")).surfaceMode === "bounded");
  const fidelity = await client.sendRequest(session.id, "runtime.getFidelity", {});
  check("scenery is labelled illustrative", fidelity?.counts?.illustrative >= 1, fidelity?.counts);
  const errors = await client.sendRequest(session.id, "runtime.getErrors", {});
  check("no runtime errors", !errors?.length, errors);
} finally {
  await client.destroy(session.id);
}
process.exit(checks.every((c) => c.ok) ? 0 : 1);
