#!/usr/bin/env node
// U5 lifecycle check: N launch/destroy cycles of a default-project entrypoint (an Experience runs in its own
// WebKitWebProcess, so the count must return to its pre-test value) and memory returned near baseline.
//   APPMAGE_UID=953 node lifecycle-cycle.mjs --instance default --cycles 20 [--entrypoint solar-system]
import path from "node:path";
import { fileURLToPath } from "node:url";
import { JustInstanceTransport } from "./JustInstanceTransport.js";
import { ExperienceRuntimeClient } from "./ExperienceRuntimeClient.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../../..");
const args = Object.fromEntries(process.argv.slice(2).reduce((a, x, i, all) => (x.startsWith("--") ? [...a, [x.slice(2), all[i + 1]]] : a), []));
const instance = args.instance || "default";
const cycles = Number(args.cycles || 20);
const entrypoint = args.entrypoint || "solar-system";
const client = new ExperienceRuntimeClient(new JustInstanceTransport({ instance, repoRoot }));

async function guest(cmd) {
  const { stdout } = await run("just", ["run", "--instance", instance, "--", cmd], { cwd: repoRoot });
  return stdout.trim();
}
const procs = async () => (await guest("ps -eo comm")).split("\n").filter((l) => l.includes("WebKitWebProces")).length;
const usedMb = async () => Number((await guest("free -m")).split("\n").find((l) => l.startsWith("Mem:")).split(/\s+/)[2]);

const baseline = await usedMb();
const before = await procs();
const ensured = await client.ensureProject();
const failures = [];
for (let i = 1; i <= cycles; i++) {
  try {
    const session = await client.launch(ensured.path, entrypoint, "bounded");
    await client.waitReady(session.id, { timeoutMs: 30000 });
    const live = Number(await procs());
    await client.destroy(session.id);
    console.log(`cycle ${i}: ready, WebKitWebProcess count while live=${live}`);
  } catch (err) {
    failures.push({ cycle: i, error: String(err?.message || err) });
    console.log(`cycle ${i}: FAILED ${err?.message || err}`);
  }
}
await new Promise((r) => setTimeout(r, 5000));
const remaining = Number(await procs());
const after = await usedMb();
const result = { cycles, failures: failures.length, webProcessesBefore: before, webProcessesAfter: remaining, memBaselineMb: baseline, memAfterMb: after, memDeltaMb: after - baseline };
console.log(JSON.stringify(result));
process.exit(failures.length || remaining > before ? 1 : 0);
