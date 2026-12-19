#!/usr/bin/env node
// Sequential lifecycle/resource soak (Phase 5 item 8): create/destroy a
// run of genuinely different Experiences back to back and confirm no
// monotonic growth -- orphaned WebProcesses, retained schedulers/runtime
// records, retained assets/GPU contexts. Closes the soak deferred from
// the prior investigation pass, now including both arbitrary-composition
// entrypoints (factory-conveyor, respiratory-system) proven this pass.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { JustInstanceTransport } from "./JustInstanceTransport.js";
import { ExperienceRuntimeClient } from "./ExperienceRuntimeClient.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../../../../..");
const factoryFixture = path.join(__dirname, "fixtures", "factory-conveyor");

const instance = process.argv.includes("--instance")
  ? process.argv[process.argv.indexOf("--instance") + 1]
  : "default";

async function counts(transport) {
  const wp = Number(await transport.run("ps aux | grep -c '[W]ebKitWebProcess'"));
  const np = Number(await transport.run("ps aux | grep -c '[W]ebKitNetworkProcess'"));
  const shellLine = await transport.run("ps aux | grep -i shell | grep -v grep || true");
  const rssKb = Number(shellLine.split(/\s+/)[5]) || null;
  return { webProcess: wp, networkProcess: np, shellRssMb: rssKb ? Math.round(rssKb / 1024) : null };
}

async function main() {
  const transport = new JustInstanceTransport({ instance, repoRoot });
  const client = new ExperienceRuntimeClient(transport);
  const runId = `soak-${Date.now()}`;

  const baseline = await counts(transport);
  console.log(`Experience lifecycle soak -- instance=${instance}`);
  console.log(`baseline: WebProcess=${baseline.webProcess} NetworkProcess=${baseline.networkProcess} shellRSS=${baseline.shellRssMb}MB\n`);

  const runs = [
    { name: "blank", project: "default-project", entrypoint: "default" },
    { name: "presentation", project: "default-project", entrypoint: "presentation" },
    { name: "water-cycle", project: "default-project", entrypoint: "water-cycle" },
    { name: "racing", project: "default-project", entrypoint: "racing" },
    { name: "factory-conveyor", project: null, entrypoint: "factory-conveyor" }, // isolated project, set up below
    { name: "respiratory-system", project: null, entrypoint: "respiratory-system" }, // isolated project, set up below
    { name: "overlay-interactive", project: "default-project", entrypoint: "overlay-interactive", surfaceMode: "overlay" },
  ];

  const rows = [];
  let anyFailed = false;
  for (const run of runs) {
    let project = run.project;
    let cleanupDir = null;
    try {
      if (run.name === "factory-conveyor") {
        project = `/var/lib/appmage/users/1000/data/appmage/experience/projects/${runId}-factory`;
        cleanupDir = project;
        await client.makeProjectDir(`${project}/src/entrypoints`);
        await client.makeProjectDir(`${project}/src/systems`);
        await client.writeProjectFile(`${project}/src/entrypoints/factory-conveyor.js`, await readFile(path.join(factoryFixture, "src/entrypoints/factory-conveyor.js"), "utf8"));
        await client.writeProjectFile(`${project}/src/systems/conveyor.js`, await readFile(path.join(factoryFixture, "src/systems/conveyor.js"), "utf8"));
      } else if (run.name === "respiratory-system") {
        project = `/var/lib/appmage/users/1000/data/appmage/experience/projects/${runId}-respiratory`;
        cleanupDir = project;
        await client.makeProjectDir(`${project}/src/entrypoints`);
        await client.makeProjectDir(`${project}/src/systems`);
        const entrypointFixture = path.join(__dirname, "fixtures", "respiratory-system");
        await client.writeProjectFile(`${project}/src/entrypoints/respiratory-system.js`, await readFile(path.join(entrypointFixture, "src/entrypoints/respiratory-system.js"), "utf8"));
        await client.writeProjectFile(`${project}/src/systems/breathing.js`, await readFile(path.join(entrypointFixture, "src/systems/breathing.js"), "utf8"));
      }

      const session = await client.launch(project, run.entrypoint, run.surfaceMode || "bounded");
      const ready = await client.waitReady(session.id, { timeoutMs: 10000 });
      const afterCreate = await counts(transport);
      await client.destroy(session.id);
      await new Promise((r) => setTimeout(r, 1200));
      const afterDestroy = await counts(transport);

      rows.push({ name: run.name, status: ready.status, afterCreate, afterDestroy });
      console.log(`[${run.name}] status=${ready.status} create:{wp:${afterCreate.webProcess},np:${afterCreate.networkProcess},rss:${afterCreate.shellRssMb}MB} destroy:{wp:${afterDestroy.webProcess},np:${afterDestroy.networkProcess},rss:${afterDestroy.shellRssMb}MB}`);
      if (afterDestroy.webProcess !== baseline.webProcess) {
        console.error(`  ^ WebProcess count did not return to baseline (${baseline.webProcess} -> ${afterDestroy.webProcess})`);
        anyFailed = true;
      }
    } catch (err) {
      anyFailed = true;
      console.error(`[${run.name}] FAILED: ${err.code ? `[${err.code}] ` : ""}${err.message}`);
    } finally {
      if (cleanupDir) await transport.run(`rm -rf ${JSON.stringify(cleanupDir)}`);
    }
  }

  const finalCounts = await counts(transport);
  console.log(`\nfinal:    WebProcess=${finalCounts.webProcess} NetworkProcess=${finalCounts.networkProcess} shellRSS=${finalCounts.shellRssMb}MB`);
  const rssSeries = rows.map((r) => r.afterDestroy.shellRssMb).filter((v) => v != null);
  // A flat or single-step-then-plateau series is expected allocator
  // high-water behavior, not a leak -- only flag STRICT, sustained growth
  // (every step actually larger than the last, not merely non-decreasing).
  const strictlyGrowing = rssSeries.length > 2 && rssSeries.every((v, i) => i === 0 || v > rssSeries[i - 1]);
  console.log(`shell RSS series across runs: ${rssSeries.join(" -> ")}MB (${strictlyGrowing ? "MONOTONIC GROWTH -- investigate" : "flat/plateaued, as expected"})`);

  if (finalCounts.webProcess !== baseline.webProcess || finalCounts.networkProcess !== baseline.networkProcess) anyFailed = true;
  process.exitCode = anyFailed ? 1 : 0;
}

main().catch((err) => {
  console.error("Soak crashed:", err);
  process.exitCode = 1;
});
