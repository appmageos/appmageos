import { createAppSyncPlan } from "./lib/app-sync-plan.mjs";
import {compileApplicationRpc} from "./lib/compile-app-rpc.mjs";
import {validateGuestStage} from "./lib/app-sync-stage.mjs";
import {assertPackageLoaderAdmission} from "./lib/app-sync-admission.mjs";
import { CATALOGUE_PATH } from "./lib/agent-catalogue-sources.mjs";
import { mkdtemp, readFile, writeFile, rm, mkdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
const exec = promisify(execFile);
const root = process.cwd();
const require = createRequire(path.join(root, "subsystems/web-runtime/apps/system-ui-server/package.json"));
let appId, instance, dryRun = false, sharedComponentApi = false;
for (const args = process.argv.slice(2); args.length;) {
  const arg = args.shift();
  if (arg === "--app" && !appId && args[0] && !args[0].startsWith("--")) appId = args.shift();
  else if (arg === "--instance" && !instance && args[0] && !args[0].startsWith("--")) instance = args.shift();
  else if (arg === "--dry-run" && !dryRun) dryRun = true;
  else if (arg === "--shared-component-api" && !sharedComponentApi) sharedComponentApi = true;
  else throw new Error(`INVALID_SYNC_OPTION: ${arg}`);
}
if (!appId || !instance || !/^[a-zA-Z0-9_-]+$/u.test(instance)) throw new Error("Require --app <app-id> and valid --instance <name>; no implicit target");
const digest = data => createHash("sha256").update(data).digest("hex");
// 5 minutes: the catalogue check takes 10 seconds, and more than one minute on a computer that also builds.
async function run(program, args) { return exec(program, args, { cwd: root, timeout: 300000, maxBuffer: 1024 * 1024 }); }
const just = args => run("just", args);
async function deploy() {
  await run("node", ["scripts/generate-agent-catalogue.mjs", "--check"]);
  if (sharedComponentApi) await run("node", ["scripts/check-agent-runtime-docs.mjs"]);
  const plan = await createAppSyncPlan(root, appId, { sharedComponentApi });
  if (dryRun) {
    await new Promise((resolve, reject) => process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`, error => error ? reject(error) : resolve()));
    return;
  }
  if (plan.coverage.backend === "pending-backend-descriptors") throw new Error("APP_BACKEND_SCOPE_NOT_YET_SUPPORTED: use an existing admitted scope until package descriptors are complete");
  if (["partial-backend-descriptors","unsupported-proxy-backend"].includes(plan.coverage.backend)) throw new Error(`APP_BACKEND_SCOPE_NOT_SUPPORTED: ${plan.coverage.backend}`);
  if (plan.requiresTransientHostRefresh && !sharedComponentApi) throw new Error("APP_TRANSIENT_HOST_REFRESH_NOT_ADMITTED: cached transient apps require --shared-component-api and a whole-instance sync reservation");
  if (plan.requiresSessionRefresh && !sharedComponentApi) throw new Error("APP_BACKEND_REFRESH_NOT_ADMITTED: private backend updates require --shared-component-api and a whole-instance sync reservation");
  if (plan.undeclared.length) throw new Error(`UNDECLARED_SOURCE: git add legitimate source first: ${plan.undeclared.join(", ")}`);
  // The instance reservation, when the coordination folder exists; a checkout without it has no
  // reservation system and proceeds.
  const coordination = path.join(root, "project", "agent-handoffs");
  const reservations = await stat(coordination).then(info => info.isDirectory(), () => false);
  let lease = {};
  if (reservations) {
    lease = JSON.parse(await readFile(path.join(coordination, "instances", `${instance}.json`), "utf8"));
    if (!["reserved", "running"].includes(lease.status) || lease.operation !== "sync") throw new Error("SYNC_RESERVATION_REQUIRED");
    const request = JSON.parse(await readFile(path.join(coordination, "requests", `${lease.requestId}.json`), "utf8"));
    if (request.worker !== lease.owner || request.instance !== instance) throw new Error("SYNC_RESERVATION_MISMATCH");
  }
  if (plan.package && !sharedComponentApi) {
    const catalog="subsystems/web-runtime/apps/system-ui-server/src/client/core/application-packages.generated.js";
    let installed="";
    try {installed=(await just(["run","--instance",instance,"--","cat",`/usr/share/appmage/web-runtime/apps/system-ui-server/src/client/core/application-packages.generated.js`])).stdout;}
    catch { /* admission check reports a typed missing-loader error */ }
    assertPackageLoaderAdmission(installed,await readFile(path.join(root,catalog),"utf8"),appId);
  }
  if (plan.requiredShared.length) {
    // An already-deployed uncommitted SDK is not a new shared change. Verify
    // installed bytes, rather than repeatedly restarting unrelated apps merely
    // because the accepted shared source has not been committed yet.
    const dependencies = plan.sharedDependencies.filter(item => plan.requiredShared.includes(item.source));
    let observed;
    try { observed = (await just(["run", "--instance", instance, "--", "sha256sum", ...dependencies.map(item => item.destination)])).stdout; }
    catch { throw new Error(`SHARED_DEPENDENCY_NOT_ADMITTED: ${plan.requiredShared.join(", ")}`); }
    const hashes = new Map(observed.trim().split("\n").map(line => [line.slice(66).trim(), line.slice(0, 64)]));
    const mismatched = dependencies.filter(item => hashes.get(item.destination) !== item.sha256);
    if (mismatched.length) throw new Error(`SHARED_DEPENDENCY_NOT_ADMITTED: ${mismatched.map(item => item.source).join(", ")}`);
  }
  const directory = await mkdtemp(path.join(tmpdir(), "appmage-app-sync-"));
  let guestDirectory;
  try {
    // Snapshot and check every source before touching the instance. RPC outputs
    // are derived here, not taken from unrelated/global transpilation.
    const staged = [];
    for (const file of plan.files) {
      const bytes = await readFile(path.join(root, file.source));
      if (digest(bytes) !== file.sha256) throw new Error(`SOURCE_CHANGED: ${file.source}`);
      staged.push({ ...file, bytes });
      if (file.source.includes("/src/server/rpc/") && file.source.endsWith(".js")) {
        const { transformSync } = require("@babel/core");
        const privateRpc = file.kind === "application" && !!plan.package;
        const compiled = Buffer.from(privateRpc ? compileApplicationRpc(bytes.toString(),file.source) : transformSync(bytes.toString(), { filename: file.source, sourceType: "module", plugins: [
          [require.resolve("@babel/plugin-proposal-decorators"), { version: "legacy" }], require.resolve("@babel/plugin-transform-runtime")
        ] }).code);
        staged.push({ source: `${file.source}.transpiled.mjs`, destination: `${file.destination}.transpiled.mjs`, sha256: digest(compiled), kind: "derived", bytes: compiled });
      }
    }
    for (let index = 0; index < staged.length; index++) {
      staged[index].file = String(index);
      await writeFile(path.join(directory, String(index)), staged[index].bytes);
      delete staged[index].bytes;
    }
    const deployment = { ...plan, files: staged, requestId: lease.requestId, owner: lease.owner };
    await writeFile(path.join(directory, "plan.json"), JSON.stringify(deployment));
    await writeFile(path.join(directory, "catalogue.json"), await readFile(path.join(root, CATALOGUE_PATH), "utf8"));
    guestDirectory = validateGuestStage((await just(["run", "--instance", instance, "--", "mktemp", "-d", "/tmp/appmage-app-sync-XXXXXXXX"])).stdout);
    process.stdout.write(`Staging ${staged.length} source/derived files for ${appId}; refresh: ${plan.refresh}\n`);
    for (const name of [...staged.map(item => item.file), "plan.json", "catalogue.json"]) await just(["write", "--instance", instance, `${guestDirectory}/${name}`, path.join(directory, name)]);
    await just(["write", "--instance", instance, `${guestDirectory}/apply.mjs`, path.join(root, "scripts/lib/app-sync-apply.mjs")]);
    await just(["write", "--instance", instance, `${guestDirectory}/scoped-agent-contracts.mjs`, path.join(root, "scripts/lib/scoped-agent-contracts.mjs")]);
    await just(["write", "--instance", instance, `${guestDirectory}/app-sync-readiness.mjs`, path.join(root, "scripts/lib/app-sync-readiness.mjs")]);
    await just(["write", "--instance", instance, `${guestDirectory}/app-sync-cleanup.mjs`, path.join(root, "scripts/lib/app-sync-cleanup.mjs")]);
    await just(["write", "--instance", instance, `${guestDirectory}/app-sync-packages.mjs`, path.join(root, "scripts/lib/app-sync-packages.mjs")]);
    const result = await just(["run", "--instance", instance, "--", "bun", `${guestDirectory}/apply.mjs`, guestDirectory]);
    process.stdout.write(result.stdout);
    const record = { ...lease, deployedRevision: digest(JSON.stringify(deployment)), deployment };
    await mkdir(path.join(root, ".runtime/deployments"), { recursive: true });
    await writeFile(path.join(root, ".runtime/deployments", `${instance}.json`), `${JSON.stringify(record, null, 2)}\n`);
    if (reservations) {
      const leasePath = path.join(coordination, "instances", `${instance}.json`);
      // Single coordinator, same lease; do not overwrite a lease changed meanwhile.
      const current = JSON.parse(await readFile(leasePath, "utf8"));
      if (current.requestId !== lease.requestId || current.owner !== lease.owner || current.operation !== "sync") throw new Error("SYNC_LEASE_CHANGED");
      await writeFile(`${leasePath}.tmp`, `${JSON.stringify(record, null, 2)}\n`);
      const { rename } = await import("node:fs/promises"); await rename(`${leasePath}.tmp`, leasePath);
    }
  } finally {
    if (guestDirectory) await just(["run", "--instance", instance, "--", "rm", "-r", "--", guestDirectory]).catch(() => {});
    await rm(directory, { recursive: true, force: true });
  }
}
// Preparation lock is shared with sync-all; dry-run never deploys or locks.
if (!dryRun && !process.env.APPMAGE_APP_SYNC_LOCKED) {
  await mkdir(path.join(root, ".runtime/locks"), { recursive: true });
  const child = spawn("flock", ["-w", "180", path.join(root, ".runtime/locks/sync-all.lock"), process.execPath, ...process.argv.slice(1)],
    { cwd: root, env: { ...process.env, APPMAGE_APP_SYNC_LOCKED: "1" }, stdio: "inherit" });
  child.on("error", error => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
  child.on("exit", code => { process.exitCode = code ?? 1; });
} else {
  try { await deploy(); } catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 1; }
}
