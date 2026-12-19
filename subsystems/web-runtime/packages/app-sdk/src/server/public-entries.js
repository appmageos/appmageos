import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";

// Installed OS-owned exports only. A namespace import map is not permission to
// serve the SDK directory. Cache metadata, not imported app code; a shared source
// update explicitly restarts the hosting runtime/gateway.
export function createSdkAssetResolver(sdkRoot) {
  let entries;
  async function loadEntries() {
    const manifest = JSON.parse(await readFile(path.join(sdkRoot, "package.json"), "utf8"));
    const result = new Map();
    for (const [key, value] of Object.entries(manifest.exports || {})) {
      if (key !== "." && !/^\.\/[a-z][a-z0-9-]*$/u.test(key)) continue;
      const target = value?.browser;
      if (typeof target !== "string" || !/^\.\/src\/client\/[a-z][a-z0-9-]*\.js$/u.test(target)) continue;
      result.set(key === "." ? "/app-sdk/index.js" : `/app-sdk/${key.slice(2)}`, target);
    }
    return result;
  }
  return async pathname => {
    if (typeof pathname !== "string" || !/^\/app-sdk\/(?:index\.js|[a-z][a-z0-9-]*)$/u.test(pathname)) return null;
    try {
      entries ||= loadEntries().catch(error => { entries = null; throw error; });
      const target = (await entries).get(pathname);
      if (!target) return null;
      const root = await realpath(path.join(sdkRoot, "src/client"));
      const file = await realpath(path.join(sdkRoot, target));
      return file.startsWith(`${root}${path.sep}`) && (await stat(file)).isFile() ? file : null;
    } catch { return null; }
  };
}
