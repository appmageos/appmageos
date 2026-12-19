// Runs only via just sync on a development instance, with a coordinator lease.
import { readFile, writeFile, copyFile, mkdir, rename, rm, stat, symlink, lstat, readlink } from "node:fs/promises";
import { mergeScopedCatalogue, mergeScopedPackageProjection } from "./scoped-agent-contracts.mjs";
import { verifyNativeUi, verifySessionRuntime, activeSessionRuntimeUnits } from "./app-sync-readiness.mjs";
import path from "node:path";
import { validateObsoleteAppFile } from "./app-sync-cleanup.mjs";
import { admittedSyncPackages, isAdmittedAgentGuide } from "./app-sync-packages.mjs";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
const exec = promisify(execFile);
const directory = process.argv[2];
if (!/^\/tmp\/appmage-app-sync-[a-zA-Z0-9]+$/u.test(directory || "")) throw new Error("INVALID_STAGE");
await stat("/usr/lib/appmage/development-mode");
const plan = JSON.parse(await readFile(`${directory}/plan.json`, "utf8"));
const allowedRoots = ["/usr/share/appmage/web-runtime/apps/system-ui-server/", "/usr/share/appmage/web-runtime/packages/app-sdk/"];
const sharedSessionFiles = new Set(["session/SessionServer.js", "session/ServiceRegistry.js", "session/RpcRouter.js", "session/ApplicationBackends.js", "session/services.js", "gateway/GatewayServer.js", "gateway/index.js"].map(file =>
  `/usr/share/appmage/web-runtime/apps/user-session-server/src/${file}`));
if (typeof plan.appId !== "string") throw new Error("INVALID_APP_ID");
const applicationFile = plan.files.find(file => file.source.endsWith("/app.json") && file.kind === "application");
const packages = admittedSyncPackages(plan, await Promise.all(plan.files.filter(file => file.source.endsWith("/app.json")).map(async file =>
  ({ file, manifest: JSON.parse(await readFile(`${directory}/${file.file}`, "utf8")) }))));
allowedRoots.push(...packages.map(item => `${item.root}/`));
const destinations = new Set();
for (const file of plan.obsolete || []) {
  validateObsoleteAppFile(file.destination, { packageRoot: applicationFile ? path.dirname(applicationFile.destination) : null, files: plan.files });
}
for (const file of plan.files) {
  const allowed = allowedRoots.some(root => file.destination.startsWith(root)) || plan.sharedComponentApi && sharedSessionFiles.has(file.destination)
    || isAdmittedAgentGuide(file, plan.sharedComponentApi);
  if (!/^\d+$/u.test(file.file) || !allowed || path.normalize(file.destination) !== file.destination || destinations.has(file.destination)) throw new Error("INVALID_DEPLOYMENT_FILE");
  destinations.add(file.destination);
  if (createHash("sha256").update(await readFile(`${directory}/${file.file}`)).digest("hex") !== file.sha256) throw new Error(`STAGE_DIGEST_MISMATCH: ${file.source}`);
}
const contractRoot = "/usr/share/appmage/agent-contracts";
const installedCatalogue = JSON.parse(await readFile(`${contractRoot}/catalogue.json`, "utf8"));
const mergedCatalogue = mergeScopedCatalogue(installedCatalogue, JSON.parse(await readFile(`${directory}/catalogue.json`, "utf8")), {
  appId: plan.appId, packageKind: packages.find(item => item.application).kind, deployedSources: plan.files.map(file => file.source)
});
const run = (program, args) => exec(program, args, { timeout: 30000, maxBuffer: 1024 * 1024 });
const { stdout: unitsText } = await run("systemctl", ["list-units", "--type=service", "--state=active,failed", "--no-legend", "--plain", "user-session-server@*.service"]);
const units = activeSessionRuntimeUnits(unitsText);
const nativeSessions = new Map();
if (plan.sharedComponentApi) for (const unit of units) {
  const uid = unit.match(/@(\d+)\./u)[1];
  const {stdout} = await run("getent", ["passwd", uid]);
  const user = stdout.split(":")[0];
  if (!/^[a-zA-Z0-9_-]+$/u.test(user)) throw new Error("INVALID_SESSION_USER");
  // Do not create desktop services for a greeter/headless/private context.
  try {
    await run("systemctl", ["--user", "-M", `${user}@`, "is-active", "appmage-desktop-shell.service"]);
    nativeSessions.set(unit, {uid, user});
  } catch { /* no active native desktop to refresh */ }
}
const temporary = [], suffix = path.basename(directory);
let unmerged = false;
try {
  await run("systemd-sysext", ["unmerge"]); unmerged = true;
  // Complete same-filesystem copies before replacing any running source.
  for (const file of plan.files) {
    await mkdir(path.dirname(file.destination), { recursive: true });
    const target = `${file.destination}.${suffix}`;
    temporary.push(target);
    const projection = file.source.endsWith("/application-packages.generated.js") ? "APPLICATION_PACKAGES"
      : file.source.endsWith("/application-backends.generated.js") ? "APPLICATION_BACKENDS" : null;
    if(projection) {
      let installed="";
      try {installed=await readFile(file.destination,"utf8");} catch(error) {if(error.code !== "ENOENT") throw error;}
      await writeFile(target,mergeScopedPackageProjection(installed,await readFile(`${directory}/${file.file}`,"utf8"),{appId:plan.appId,appIds:packages.map(item=>item.id),exportName:projection}));
    } else await copyFile(`${directory}/${file.file}`, target);
  }
  if (plan.sharedComponentApi) for (const unit of units) await run("systemctl", ["stop", unit]);
  for (const file of plan.files) await rename(`${file.destination}.${suffix}`, file.destination);
  for (const file of plan.obsolete || []) {
    if (destinations.has(file.destination)) throw new Error("OBSOLETE_SOURCE_STILL_DEPLOYED");
    await rm(file.destination, { force: true });
  }
  for (const {root: packageRoot} of packages) {
    const packageJson = JSON.parse(await readFile(`${packageRoot}/package.json`, "utf8"));
    if (packageJson.dependencies?.["@appmage/app-sdk"] === "file:../../packages/app-sdk") {
      const parent = `${packageRoot}/node_modules/@appmage`, link = `${parent}/app-sdk`;
      await mkdir(parent, { recursive: true });
      const target = path.relative(parent, "/usr/share/appmage/web-runtime/packages/app-sdk");
      let existing; try { existing = await lstat(link); } catch (error) { if (error.code !== "ENOENT") throw error; }
      if (existing && (!existing.isSymbolicLink() || await readlink(link) !== target)) throw new Error("EXISTING_APP_SDK_DEPENDENCY_CONFLICT");
      if (!existing) await symlink(target, link, "dir");
    }
  }
  const catalogueTarget = `${contractRoot}/catalogue.json.${suffix}`;
  temporary.push(catalogueTarget); await writeFile(catalogueTarget, `${JSON.stringify(mergedCatalogue, null, 2)}\n`);
  await rename(catalogueTarget, `${contractRoot}/catalogue.json`);
} finally {
  for (const target of temporary) await rm(target, { force: true });
  if (unmerged) await run("systemd-sysext", ["refresh"]);
  if (plan.sharedComponentApi && unmerged) {
    // Mount-namespace refresh; leave logind, greetd and compositor untouched.
    await run("systemctl", ["restart", "user-session-gateway.service"]);
    for (const unit of units) {
      await run("systemctl", ["restart", unit]);
      const context = nativeSessions.get(unit);
      if (!context) continue;
      const {uid, user} = context;
      // Type=simple is not runtime readiness. Warm the read-only UI service
      // before a native page submits its first authentication/bootstrap RPC.
      await verifySessionRuntime(uid, {run});
      await run("systemctl", ["--user", "-M", `${user}@`, "restart", "appmage-session-agent.service", "appmage-desktop-shell.service"]);
      await verifyNativeUi(uid, {run,
        restartShell: () => run("systemctl", ["--user", "-M", `${user}@`, "restart", "appmage-desktop-shell.service"])});
    }
  }
}
process.stdout.write(`${JSON.stringify({ ok: true, appId: plan.appId, files: plan.files.length, refresh: plan.refresh })}\n`);
