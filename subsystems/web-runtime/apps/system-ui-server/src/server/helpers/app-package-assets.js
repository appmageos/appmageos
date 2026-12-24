import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import { createSdkAssetResolver } from "../../../../../packages/app-sdk/src/server/public-entries.js";

// Only the generated OS-owned catalog is admitted here. A user manifest cannot
// register a same-origin/privileged surface. Private backend/docs/tests are never
// served by the public asset route.
export async function resolvePackageAsset(appsRoot, catalog, packageName, relative) {
  if (!catalog.some(item => item.package === packageName) || typeof relative !== "string"
    || relative.includes("\0") || relative.includes("\\") || relative.split("/").includes("..")
    || !(relative.startsWith("src/client/") || relative.startsWith("assets/"))) return null;
  try {
    const root = await realpath(path.join(appsRoot, packageName));
    const file = await realpath(path.join(root, relative));
    if (!file.startsWith(`${root}${path.sep}`) || !(await stat(file)).isFile()) return null;
    // A symlink inside public source must not reveal private package directories.
    const canonicalRelative = path.relative(root, file).split(path.sep).join("/");
    return canonicalRelative.startsWith("src/client/") || canonicalRelative.startsWith("assets/") ? file : null;
  } catch { return null; }
}

export function installPackageAssetHandlers(fileServer, { appsRoot, catalog, clientIndex, development, log }) {
  fileServer.registerHandler("/app-packages/:package/:assetPath(*)", { access: "login", bytes: "system" }, async (req, res) => {
    if (!["GET", "HEAD"].includes(req.method)) return res.status(405).send("");
    let decoded;
    try { decoded = decodeURIComponent(new URL(req.originalUrl || req.url, "http://localhost").pathname); }
    catch { return res.status(400).send(""); }
    const match = decoded.match(/^\/app-packages\/([^/]+)\/(.+)$/u);
    const file = match && await resolvePackageAsset(appsRoot, catalog, match[1], match[2]);
    if (!file) return res.status(404).send("");
    res.set("Cache-Control", development ? "no-store" : "no-cache");
    res.set("X-Content-Type-Options", "nosniff");
    return res.sendFile(file, error => { if (error) { log?.warn("Package asset delivery failed", { code: error.code }); if (!res.headersSent) res.status(404).send(""); } });
  });
  const resolveSdkAsset = createSdkAssetResolver(path.resolve(appsRoot, "../packages/app-sdk"));
  fileServer.registerHandler("/app-sdk/:entry", { access: "login", bytes: "system" }, async (req, res) => {
    if (!["GET", "HEAD"].includes(req.method)) return res.status(405).send("");
    const file = await resolveSdkAsset(new URL(req.originalUrl || req.url, "http://localhost").pathname);
    if (!file) return res.status(404).send("");
    res.set("Cache-Control", development ? "no-store" : "no-cache");
    res.set("X-Content-Type-Options", "nosniff");
    return res.sendFile(file);
  });
  for (const entry of catalog.flatMap(item => item.entrypoints).filter(entry => entry.route)) fileServer.registerHandler(entry.route, { access: "login", bytes: "system" }, (req, res, next) => {
    if (path.extname(new URL(req.originalUrl || req.url, "http://localhost").pathname)) return next();
    if (!["GET", "HEAD"].includes(req.method)) return next();
    return res.sendFile(clientIndex);
  });
}
