#!/usr/bin/env bun
/**
 * APP-BUNDLES prototype: prebuild one app page's client modules into a single file.
 *
 * Off by default. A page uses a prebuilt file only when localStorage "appmage.prebuiltClient" is "1"
 * and /prebuilt/<route>.js exists (src/client/index.html); otherwise it loads the module graph as
 * before. Runs with the OS's own pinned Bun, inside the instance:
 *
 *   bun app-bundle-build.mjs --root /usr/share/appmage/web-runtime --urls urls.json [--out <dir>]
 *
 * urls.json maps a route ("/settings") to the module URLs that page loaded at start-up (read from
 * its resource timing by scripts/perf/app-load-bench-guest.py). Every listed module goes into one
 * bundle, evaluated once; the bundle registers them by URL path so ComponentManager and any
 * computed import() get the bundled module instead of a second copy. A module that is not listed
 * still loads from its URL as before.
 *
 * import.meta.url keeps the module's original URL, so `new URL("./Child.js", import.meta.url)`
 * still names the child's own path, and computed import()s resolve against the original module.
 */
import path from "node:path";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile, rm } from "node:fs/promises";

// Bare names from src/client/index.html's import map. Large 3D libraries stay external (loaded by
// the import map as before); the rest are bundled.
export const IMPORT_MAP = {
  "@appmage/app-sdk": "/app-sdk/index.js",
  "zod": "/node_modules/zod/index.js",
  "mustache": "/node_modules/mustache/mustache.mjs",
};
export const EXTERNAL = [/^three(\/|$)/u, /^@pixiv\//u];

/** Installed tree layout, the same mapping the gateway serves (GatewayServer.js). */
export function makeLayout(root) {
  const web = path.resolve(root);
  const core = path.join(web, "apps/system-ui-server/src/client");
  return {
    urlToFile(url) {
      const pathname = url.split(/[?#]/u)[0];
      let m;
      if ((m = /^\/app-packages\/([a-zA-Z0-9_-]+)\/((?:src\/client|assets)\/.+)$/u.exec(pathname))) return path.join(web, "apps", m[1], m[2]);
      if (pathname === "/app-sdk/index.js") return path.join(web, "packages/app-sdk/src/client/index.js");
      if ((m = /^\/app-sdk\/([a-z][a-z0-9-]*)$/u.exec(pathname))) return path.join(web, "packages/app-sdk/src/client", `${m[1]}.js`);
      if (pathname.startsWith("/node_modules/")) return path.join(web, "apps/system-ui-server", pathname.slice(1));
      if (!pathname.startsWith("/")) return null;
      return path.join(core, pathname.slice(1));
    },
    fileToUrl(file) {
      const rel = (base) => path.relative(base, file).split(path.sep).join("/");
      const inside = (base) => !rel(base).startsWith("..") && !path.isAbsolute(rel(base));
      const sdk = path.join(web, "packages/app-sdk/src/client");
      if (inside(sdk)) return rel(sdk) === "index.js" ? "/app-sdk/index.js" : `/app-sdk/${rel(sdk).replace(/\.js$/u, "")}`;
      const nm = path.join(web, "apps/system-ui-server/node_modules");
      if (inside(nm)) return `/node_modules/${rel(nm)}`;
      if (inside(core)) return `/${rel(core)}`;
      const apps = path.join(web, "apps");
      if (inside(apps)) {
        const [pkg, ...restParts] = rel(apps).split("/");
        return `/app-packages/${pkg}/${restParts.join("/")}`;
      }
      return null;
    },
  };
}

/**
 * Keep a bundled module's own URL semantics: import.meta.url is its original URL, and a computed
 * import() goes through the page's prebuilt registry, resolved against that original URL.
 */
export function rewriteSource(source, url) {
  const original = `(globalThis.location ? new URL(${JSON.stringify(url)}, globalThis.location.href).href : ${JSON.stringify(url)})`;
  let out = source.replace(/\bimport\.meta\.url\b/gu, original);
  // Every dynamic import() goes through the registry: a listed module is the bundled one, anything
  // else loads from its URL, resolved against this module's original URL, as before.
  out = out.replace(/(?<![.\w$])import\(/gu, `globalThis.__appmagePrebuiltImport(${JSON.stringify(url)}, `);
  return out;
}

/** The bundle's entry module: every listed module, registered by URL path. */
export function entrySource(urls) {
  const lines = [];
  const pairs = [];
  urls.forEach((url, index) => {
    lines.push(`import * as m${index} from ${JSON.stringify(url)};`);
    pairs.push(`[${JSON.stringify(url)}, m${index}]`);
  });
  lines.push(`const modules = new Map([${pairs.join(", ")}]);`);
  lines.push(`export { modules };`);
  return lines.join("\n") + "\n";
}

/** Runtime shim, installed before any bundled module runs (bundled first, see build()). */
export const RUNTIME = `
const registry = globalThis.__appmagePrebuiltModules || (globalThis.__appmagePrebuiltModules = new Map());
globalThis.__appmagePrebuiltImport = function prebuiltImport(baseOrUrl, maybeUrl) {
  const hasBase = arguments.length > 1;
  const spec = String(hasBase ? maybeUrl : baseOrUrl);
  const base = hasBase ? new URL(baseOrUrl, globalThis.location.href).href : globalThis.location.href;
  const resolved = new URL(spec, base);
  const hit = resolved.origin === globalThis.location.origin && !resolved.search && registry.get(resolved.pathname);
  if (hit) return Promise.resolve(hit);
  return import(resolved.href);
};
`;

/** Plain Bun.build plugin: resolve the OS's URL-style specifiers to installed files. */
export function urlPlugin(layout) {
  return {
    name: "appmage-url-modules",
    setup(build) {
      build.onResolve({ filter: /^(\/|@appmage\/app-sdk|zod$|mustache$)/u }, (args) => {
        let spec = args.path;
        if (IMPORT_MAP[spec]) spec = IMPORT_MAP[spec];
        else if (spec.startsWith("@appmage/app-sdk/")) spec = `/app-sdk/${spec.slice("@appmage/app-sdk/".length)}`;
        if (!spec.startsWith("/")) return undefined;
        // Already a real file (an entry, or a path Bun resolved itself): keep it.
        if (existsSync(spec)) return { path: spec };
        const file = layout.urlToFile(spec);
        return file ? { path: file } : undefined;
      });
      build.onLoad({ filter: /\.(m?js)$/u }, async (args) => {
        const url = layout.fileToUrl(args.path);
        const source = await readFile(args.path, "utf8");
        if (!url || url.startsWith("/node_modules/")) return { contents: source, loader: "js" };
        return { contents: rewriteSource(source, url), loader: "js" };
      });
    },
  };
}

export function bundleName(route) {
  const name = String(route).split("/").filter(Boolean)[0] || "desktop";
  if (!/^[a-z0-9][a-z0-9-]*$/u.test(name)) throw new Error(`bad route ${route}`);
  return name;
}

async function build({ root, urlsByRoute, out }) {
  const layout = makeLayout(root);
  const work = path.join(out, ".work");
  await mkdir(work, { recursive: true });
  const results = {};
  for (const [route, rawUrls] of Object.entries(urlsByRoute)) {
    const urls = [...new Set(rawUrls.map((u) => new URL(u, "http://x").pathname))]
      .filter((u) => /\.m?js$|^\/app-sdk\//u.test(u) && layout.urlToFile(u))
      .filter((u) => !u.startsWith("/prebuilt/") && !u.startsWith("/vendor/"));
    const name = bundleName(route);
    const runtimeFile = path.join(work, `${name}.runtime.js`);
    const entryFile = path.join(work, `${name}.entry.js`);
    await writeFile(runtimeFile, RUNTIME);
    // The runtime shim is imported first so it is evaluated before any bundled module.
    await writeFile(entryFile, `import "./${name}.runtime.js";\n${entrySource(urls)}for (const [u, m] of modules) globalThis.__appmagePrebuiltModules.set(u, m);\n`);
    const result = await Bun.build({
      entrypoints: [entryFile],
      outdir: out,
      naming: `${name}.js`,
      target: "browser",
      format: "esm",
      splitting: false,
      // Class names stay: Logger and component lookup use constructor.name.
      minify: { whitespace: true, syntax: true, identifiers: false },
      external: ["three", "three/*", "@pixiv/*"],
      plugins: [urlPlugin(layout)],
    });
    if (!result.success) throw new AggregateError(result.logs, `bundle ${route} failed`);
    results[route] = { file: path.join(out, `${name}.js`), modules: urls.length, bytes: result.outputs.reduce((a, o) => a + o.size, 0) };
  }
  await rm(work, { recursive: true, force: true });
  return results;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const opt = (name, fallback) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : fallback; };
  const root = opt("--root", "/usr/share/appmage/web-runtime");
  const out = opt("--out", path.join(root, "apps/system-ui-server/src/client/prebuilt"));
  const urlsByRoute = JSON.parse(await readFile(opt("--urls"), "utf8"));
  const results = await build({ root, urlsByRoute, out });
  process.stdout.write(`${JSON.stringify(results)}\n`);
}
