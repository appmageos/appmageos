import path from "node:path";

// Trust only exact reviewed source files; binary cleanup additionally needs an
// admitted owning counterpart. Never accepts a directory or a user-data path.
export function validateObsoleteAppFile(destination, { packageRoot = null, files = [] } = {}) {
  const root = "/usr/share/appmage/web-runtime/apps/system-ui-server/";
  if (typeof destination !== "string") throw new Error("INVALID_OBSOLETE_APP_SOURCE");
  const relative = destination.startsWith(root) ? destination.slice(root.length) : "";
  if (path.normalize(destination) !== destination || !relative || !/^[A-Za-z0-9_./-]+$/u.test(relative)
    || relative.split("/").some(part => !part || part === "." || part === "..")) throw new Error("INVALID_OBSOLETE_APP_SOURCE");
  if (relative.startsWith("src/client/assets/")) {
    const assetPath = relative.slice("src/client/assets/".length);
    if (!/^(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.(?:css|svg|png|webp|woff2?|ttf|vrm)$/u.test(assetPath)
      || !packageRoot || !files.some(file => file.kind === "application"
        && file.destination === `${packageRoot}/assets/${assetPath}`)) throw new Error("INVALID_OBSOLETE_APP_SOURCE");
    return;
  }
  const prefix = relative.startsWith("src/client/vendor/") ? "src/client/vendor/"
    : /^src\/client\/components\/.*\/(?:test-corpus|fixtures)\//u.test(relative) ? "tests/fixtures/" : null;
  if (prefix) {
    const allowed = prefix === "tests/fixtures/" ? /\.(?:docx|xlsx|pptx|pdf|odt|ods|odp|csv|tsv|html|txt)$/u : /\.(?:js|mjs|css|woff2?|ttf|wasm|png|svg|webp)$/u;
    if (!allowed.test(relative) || !packageRoot || !files.some(file => file.kind === "application"
      && file.destination.startsWith(`${packageRoot}/${prefix}`) && path.basename(file.destination) === path.basename(relative))) throw new Error("INVALID_OBSOLETE_APP_SOURCE");
    return;
  }
  if (!(relative.startsWith("src/client/") || relative.startsWith("tests/") || relative.startsWith("src/server/rpc/") || relative.startsWith("src/server/services/"))
    || !/\.(?:js|mjs|json|css|md)$/u.test(relative)) throw new Error("INVALID_OBSOLETE_APP_SOURCE");
}
