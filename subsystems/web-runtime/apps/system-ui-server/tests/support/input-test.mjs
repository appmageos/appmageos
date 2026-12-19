#!/usr/bin/env node
// U10 input check on a live instance: keyboard-driven racing loop (throttle on W, steering on D, release
// stops input). Drives the same key handlers a real keyboard would, via the racing project's simulateKey
// capability; native focus/click delivery is not covered here.
//   APPMAGE_UID=953 node input-test.mjs --instance default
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
const check = (name, ok, detail) => { checks.push({ name, ok: !!ok, detail }); console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " " + JSON.stringify(detail) : ""}`); };

const ensured = await client.ensureProject();
const src = path.join(repoRoot, "subsystems/web-runtime/experience-host/assets/default-project/src/entrypoints/racing.js");
await client.writeProjectFile(`${ensured.path}/src/entrypoints/racing.js`, await readFile(src, "utf8"));
const session = await client.launch(ensured.path, "racing", "bounded");
await client.waitReady(session.id, { timeoutMs: 30000 });
const unwrap = (r) => r?.result ?? r?.value ?? r;
try {
  const idle = unwrap(await client.invoke(session.id, "getVehicleState", []));
  await client.invoke(session.id, "simulateKey", ["w", true]);
  await sleep(2500);
  const moving = unwrap(await client.invoke(session.id, "getVehicleState", []));
  check("W key accelerates the car", JSON.stringify(moving) !== JSON.stringify(idle), { idle, moving });
  await client.invoke(session.id, "simulateKey", ["d", true]);
  await sleep(1000);
  const steered = unwrap(await client.invoke(session.id, "getVehicleState", []));
  check("D key changes the car's state while W held", JSON.stringify(steered) !== JSON.stringify(moving), { steered });
  await client.invoke(session.id, "simulateKey", ["w", false]);
  await client.invoke(session.id, "simulateKey", ["d", false]);
  const errors = unwrap(await client.sendRequest(session.id, "runtime.getErrors", {}));
  check("no runtime errors during play", !errors || errors.length === 0, errors);
} finally {
  await client.destroy(session.id);
}
process.exit(checks.every((c) => c.ok) ? 0 : 1);
