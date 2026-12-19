import { readFile, readdir, mkdir, lstat, realpath, copyFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { readApplicationPackages } from "./app-package-manifests.mjs";
import { stageApplicationBackends } from "./stage-app-backends.mjs";
import { installAppPackageLinks } from "../install-app-package-links.mjs";

const exec = promisify(execFile), base = "subsystems/web-runtime/";

// CLI/build preparation only. Exact source-derived package scopes, never app
// execution or a second deployment registry. Stage before touching a guest.
export async function stageApplicationPackages(sourceRoot, runtimeRoot) {
  sourceRoot = await realpath(sourceRoot);
  const apps = await readApplicationPackages(sourceRoot);
  const scopes = apps.map(app => `${base}apps/${app.package}/`);
  const sdks = [];
  for (const entry of await readdir(path.join(sourceRoot, base, "packages"), { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^[a-z0-9][a-z0-9-]*$/u.test(entry.name)) continue;
    const prefix = `${base}packages/${entry.name}/`;
    try { await readFile(path.join(sourceRoot, prefix, "package.json")); }
    catch (error) { if (error.code === "ENOENT") continue; throw error; }
    scopes.push(prefix); sdks.push(entry.name);
  }
  const { stdout: unknown } = await exec("git", ["ls-files", "--others", "--exclude-standard", "-z", "--", ...scopes], { cwd: sourceRoot, maxBuffer: 4 * 1024 * 1024 });
  if (unknown) throw new Error(`UNDECLARED_APP_PACKAGE_INPUTS: ${unknown.split("\0").filter(Boolean).join(", ")}`);
  const { stdout } = await exec("git", ["ls-files", "-z", "--", ...scopes], { cwd: sourceRoot, maxBuffer: 4 * 1024 * 1024 });
  const files = [...new Set(stdout.split("\0").filter(Boolean))].sort();
  for (const app of apps) {
    const required = [app.manifestSource, ...app.entrypoints.flatMap(entry => [entry.componentSource, entry.layoutSource].filter(Boolean)), app.docsSource];
    if (required.some(file => !files.includes(file))) throw new Error(`UNDECLARED_APP_PACKAGE_INPUTS: ${app.id}`);
  }
  for (const source of files) {
    if (!scopes.some(prefix => source.startsWith(prefix)) || path.posix.normalize(source) !== source
      || source.endsWith(".transpiled.mjs") || source.split("/").includes("node_modules")) throw new Error(`INVALID_APP_PACKAGE_INPUT: ${source}`);
    const canonical = await realpath(path.join(sourceRoot, source));
    if (canonical !== path.join(sourceRoot, source) || !(await lstat(canonical)).isFile()) throw new Error(`APP_PACKAGE_INPUT_ESCAPE: ${source}`);
  }
  for (const source of files) {
    const destination = path.join(runtimeRoot, source.slice(base.length));
    await mkdir(path.dirname(destination), { recursive: true });
    await copyFile(path.join(sourceRoot, source), destination);
  }
  const compiled = await stageApplicationBackends(sourceRoot, runtimeRoot);
  await installAppPackageLinks(runtimeRoot);
  return { apps: apps.map(app => app.package), sdks: sdks.sort(), files: files.length, compiled: compiled.length };
}
