#!/usr/bin/env node
// Launch an Experience fixture (or a default-project entrypoint) on a dev instance and leave it
// running. Thin wrapper over ExperienceRuntimeClient -- no new agent API, same calls as the tests.
//
//   node launch-experience.mjs --instance default --fixture aquarium [--entrypoint aquarium] [--mode overlay]
//   node launch-experience.mjs --instance default --default-project solar-system --mode bounded
//   node launch-experience.mjs --instance default --destroy <sessionId>
//   node launch-experience.mjs --instance default --status <sessionId>   # errors + world state
//   node launch-experience.mjs --instance default --reload <sessionId> --module systems/flight
//       # pushes default-project/src/<module>.js into the live project, then runtime.reloadModule (no restart)
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { JustInstanceTransport } from "./JustInstanceTransport.js";
import { ExperienceRuntimeClient } from "./ExperienceRuntimeClient.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../../../../..");
const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith("--") ? [...acc, [a.slice(2), all[i + 1] && !all[i + 1].startsWith("--") ? all[i + 1] : true]] : acc), []));

const client = new ExperienceRuntimeClient(new JustInstanceTransport({ instance: args.instance || "default", repoRoot }));

async function walk(dir, base = dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await walk(full, base));
    else out.push(path.relative(base, full));
  }
  return out;
}

async function pushDefaultProjectFile(rel) {
  const ensured = await client.ensureProject();
  const src = path.join(repoRoot, "subsystems/web-runtime/experience-host/assets/default-project", rel);
  const dest = `${ensured.path}/${rel}`;
  await client.makeProjectDir(path.posix.dirname(dest));
  await client.writeProjectFile(dest, await readFile(src, "utf8"));
}

if (args.reload) {
  if (!args.module) throw new Error("--reload <sessionId> needs --module <moduleId>");
  await pushDefaultProjectFile(`src/${args.module}.js`);
  console.log(JSON.stringify(await client.reload(args.reload, args.module)));
} else if (args.destroy) {
  console.log(JSON.stringify(await client.destroy(args.destroy)));
} else if (args.status) {
  console.log(JSON.stringify({ session: await client.getSession(args.status), errors: await client.sendRequest(args.status, "runtime.getErrors", {}), world: await client.getWorldState(args.status) }, null, 2));
} else {
  const mode = args.mode || "overlay";
  let projectPath, entrypoint;
  if (args["default-project"]) {
    const ensured = await client.ensureProject();
    projectPath = ensured.path;
    entrypoint = args["default-project"];
    const src = path.join(repoRoot, "subsystems/web-runtime/experience-host/assets/default-project/src/entrypoints", `${entrypoint}.js`);
    await client.writeProjectFile(`${projectPath}/src/entrypoints/${entrypoint}.js`, await readFile(src, "utf8"));
    // reloadable project modules the entrypoints rely on
    for (const mod of ["systems/flight", "systems/comic", "systems/anatomy"]) {
      try { await pushDefaultProjectFile(`src/${mod}.js`); } catch { /* module not present in this checkout */ }
    }
  } else {
    const fixture = args.fixture;
    if (!fixture) throw new Error("pass --fixture <name> or --default-project <entrypoint>");
    entrypoint = args.entrypoint || fixture;
    const fixtureDir = path.join(here, "fixtures", fixture);
    const ensured = await client.ensureProject();
    projectPath = `${path.posix.dirname(ensured.path)}/${fixture}-${Date.now()}`;
    for (const rel of await walk(fixtureDir)) {
      const dest = `${projectPath}/${rel}`;
      await client.makeProjectDir(path.posix.dirname(dest));
      await client.writeProjectFile(dest, await readFile(path.join(fixtureDir, rel), "utf8"));
    }
  }
  const session = await client.launch(projectPath, entrypoint, mode);
  const ready = await client.waitReady(session.id, { timeoutMs: 20000 });
  console.log(JSON.stringify({ sessionId: session.id, status: ready.status, project: projectPath, entrypoint, mode }));
}
