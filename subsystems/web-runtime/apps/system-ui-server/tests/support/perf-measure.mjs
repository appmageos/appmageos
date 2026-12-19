#!/usr/bin/env node
// U7 measurement: cold start to READY and frame rate over a window, for one default-project entrypoint.
//   APPMAGE_UID=953 node perf-measure.mjs --instance default --entrypoint solar-system --seconds 60
import path from "node:path";
import { fileURLToPath } from "node:url";
import { JustInstanceTransport } from "./JustInstanceTransport.js";
import { ExperienceRuntimeClient } from "./ExperienceRuntimeClient.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../../..");
const args = Object.fromEntries(process.argv.slice(2).reduce((a, x, i, all) => (x.startsWith("--") ? [...a, [x.slice(2), all[i + 1]]] : a), []));
const client = new ExperienceRuntimeClient(new JustInstanceTransport({ instance: args.instance || "default", repoRoot }));
const seconds = Number(args.seconds || 60);

const ensured = await client.ensureProject();
const t0 = Date.now();
const session = await client.launch(ensured.path, args.entrypoint || "solar-system", "bounded");
await client.waitReady(session.id, { timeoutMs: 60000 });
const coldStartMs = Date.now() - t0;
const m = () => client.sendRequest(session.id, "runtime.getMetrics", {});
const a = await m(); const ta = Date.now();
const fpsSamples = [];
while (Date.now() - ta < seconds * 1000) { await new Promise((r) => setTimeout(r, 5000)); fpsSamples.push((await m()).fps); }
const b = await m(); const tb = Date.now();
await client.destroy(session.id);
fpsSamples.sort((x, y) => x - y);
console.log(JSON.stringify({
  entrypoint: args.entrypoint || "solar-system", coldStartMs, entityCount: b.entityCount, schedulerMode: b.schedulerMode,
  avgFps: +((b.frameCount - a.frameCount) / ((tb - ta) / 1000)).toFixed(1), medianEngineFps: fpsSamples[Math.floor(fpsSamples.length / 2)],
}));
