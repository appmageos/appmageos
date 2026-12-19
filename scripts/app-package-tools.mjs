import { readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { readApplicationPackages } from "./lib/app-package-manifests.mjs";
import {compileApplicationRpc} from "./lib/compile-app-rpc.mjs";
import { withAppTestEnvironment } from "./lib/app-test-environment.mjs";
const [operation, appId, ...options] = process.argv.slice(2);
if (!["deps", "test", "compile"].includes(operation) || !appId) throw new Error("Usage: app-package-tools.mjs deps|test|compile <app-id>");
if (options.some(option => option !== "--allow-network") || options.length > 1 || options.length && operation !== "deps") throw new Error("INVALID_APP_PACKAGE_TOOL_OPTION");
const root = await realpath(process.cwd());
const descriptor = (await readApplicationPackages(root)).find(item => item.id === appId);
if (!descriptor) throw new Error(`APP_PACKAGE_NOT_FOUND: ${appId}`);
const packageRoot = path.join(root, "subsystems/web-runtime/apps", descriptor.package);
async function compilePrivateRpcs() {
  for(const rpc of descriptor.backendModules.rpcs) {
    const file=path.join(root,rpc.source);
    await writeFile(`${file}.transpiled.mjs`,compileApplicationRpc(await readFile(file,"utf8"),file));
  }
}
if(operation === "compile") {
  await compilePrivateRpcs();
  process.stdout.write(`Compiled ${descriptor.backendModules.rpcs.length} private RPC module(s) for ${appId}\n`);
  process.exit(0);
}
const packageJson = JSON.parse(await readFile(path.join(packageRoot, "package.json"), "utf8"));
// Development dependency preparation is offline and never runs install scripts.
// Only local declared platform dependencies are admitted by this initial tool.
for (const dependency of Object.values(packageJson.dependencies || {})) {
  if (typeof dependency !== "string" || !dependency.startsWith("file:")) throw new Error("NONLOCAL_APP_DEPENDENCY_REQUIRES_LOCKED_INSTALL_SUPPORT");
  const target = await realpath(path.resolve(packageRoot, dependency.slice(5)));
  if (!target.startsWith(`${root}/subsystems/web-runtime/packages/`)) throw new Error("APP_DEPENDENCY_ESCAPES_PLATFORM_PACKAGES");
}
const run = (program, args, env = process.env) => new Promise((resolve, reject) => {
  const child = spawn(program, args, { cwd: packageRoot, stdio: "inherit", env });
  child.on("error", reject); child.on("exit", code => code === 0 ? resolve() : reject(new Error(`${program} exited ${code}`)));
});
await run("npm", ["install", ...(options.includes("--allow-network") ? [] : ["--offline"]), "--ignore-scripts", "--no-audit", "--no-fund", "--install-links=false"]);
if (operation === "test") {
  await compilePrivateRpcs();
  if(typeof packageJson.scripts?.test!=="string" || !packageJson.scripts.test.trim()) throw new Error("APP_TEST_SCRIPT_REQUIRED");
  await withAppTestEnvironment(env => run("npm", ["run", "test"], env));
}
