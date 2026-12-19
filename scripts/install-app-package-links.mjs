// Build/development preparation only; no traditional host package manager.
import { readFile, readdir, mkdir, realpath, lstat, readlink, symlink } from "node:fs/promises";
import path from "node:path";
export async function installAppPackageLinks(runtimeRoot) {
  const root = await realpath(runtimeRoot);
  for (const entry of await readdir(path.join(root, "apps"), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const appRoot = path.join(root, "apps", entry.name);
    try { await readFile(path.join(appRoot, "app.json")); }
    catch (error) { if (error.code === "ENOENT") continue; throw error; }
    const pkg = JSON.parse(await readFile(path.join(appRoot, "package.json"), "utf8"));
    for (const [name, value] of Object.entries(pkg.dependencies || {})) {
      if (!value.startsWith("file:")) continue; // locked third-party installation is separate
      if (!/^@appmage\/[a-zA-Z0-9_-]+$/u.test(name)) throw new Error("INVALID_PLATFORM_PACKAGE_NAME");
      const target = await realpath(path.resolve(appRoot, value.slice(5)));
      if (!target.startsWith(`${root}/packages/`)) throw new Error("PLATFORM_PACKAGE_LINK_ESCAPE");
      const link = path.join(appRoot, "node_modules", name);
      await mkdir(path.dirname(link), { recursive: true });
      const relative = path.relative(path.dirname(link), target);
      let existing; try { existing = await lstat(link); } catch (error) { if (error.code !== "ENOENT") throw error; }
      if (existing && (!existing.isSymbolicLink() || await readlink(link) !== relative)) throw new Error(`PLATFORM_PACKAGE_LINK_CONFLICT: ${name}`);
      if (!existing) await symlink(relative, link, "dir");
    }
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname) await installAppPackageLinks(process.argv[2]);
