import { readFile, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import {extractApplicationBackend} from "./app-package-backends.mjs";

const identityKeys = ["name", "icon", "category", "aliases", "searchWords", "mimeTypes", "pinned", "agentCommandCategories"];
const launchKeys = ["policy", "contextKey", "width", "height", "mini", "window", "allowElevatedLaunch", "elevatedScopes"];
// TASK-626: an app with a mini window declares its size, so a launch straight into mini (the
// Assistant's wake word) opens at that size instead of full size and then shrinking.
const validMiniSize = (mini) => mini === undefined || (mini && typeof mini === "object" && !Array.isArray(mini)
  && Object.keys(mini).every((k) => k === "width" || k === "height")
  && [mini.width, mini.height].every((n) => Number.isInteger(n) && n >= 160 && n <= 1600));

// TASK-671: an app's window declaration -- `resident` (kept warm and hidden instead of closed)
// and its `modes`, each with its own size (and, for small modes, where it sits). The same
// platform shows any app in any declared mode, already sized and laid out before it maps.
const MODE_NAME = /^[a-z][a-z0-9-]{0,31}$/u;
const ANCHOR_NAMES = new Set(["top-left", "top-center", "top-right", "middle-left", "center", "middle-right", "bottom-left", "bottom-center", "bottom-right"]);
export const validWindowSpec = (spec) => spec === undefined || (spec && typeof spec === "object" && !Array.isArray(spec)
  && Object.keys(spec).every((k) => k === "resident" || k === "modes")
  && (spec.resident === undefined || typeof spec.resident === "boolean")
  && (spec.modes === undefined || (spec.modes && typeof spec.modes === "object" && !Array.isArray(spec.modes)
    && Object.keys(spec.modes).length >= 1 && Object.keys(spec.modes).length <= 8
    && Object.entries(spec.modes).every(([name, mode]) => MODE_NAME.test(name) && mode && typeof mode === "object" && !Array.isArray(mode)
      && Object.keys(mode).every((k) => ["width", "height", "position", "component"].includes(k))
      && [mode.width, mode.height].every((n) => Number.isInteger(n) && n >= 160 && n <= 4096)
      && (mode.position === undefined || ANCHOR_NAMES.has(mode.position))
      && (mode.component === undefined || /^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(mode.component))))));

/** What people type to find the app, per language ("es": ["impresoras"]); `aliases` are the English ones. */
export const validSearchWords = (words) => words === undefined || (words && typeof words === "object" && !Array.isArray(words)
  && Object.entries(words).every(([language, list]) => /^[a-z]{2}$/u.test(language) && Array.isArray(list) && list.length <= 32
    && list.every((word) => typeof word === "string" && word.trim() === word && word.length > 0 && word.length <= 64)));

// Reviewed OS-owned relocation cleanup only. No directories, globs, arbitrary
// filesystem paths or shared core entrypoints; never an untrusted app request.
export function validateReplacedSources(value, { ownedCoreHelpers = new Set(), ownedAssets = new Set(), ownedVendors = new Set(), ownedFixtures = new Set() } = {}) {
  if (value === undefined) return [];
  const prefix = "subsystems/web-runtime/apps/system-ui-server/";
  if (!Array.isArray(value) || value.length > 512 || new Set(value).size !== value.length)
    throw new Error("INVALID_APP_REPLACED_SOURCES");
  for (const source of value) {
    if (typeof source !== "string") throw new Error("INVALID_APP_REPLACED_SOURCE");
    const relative = source.startsWith(prefix) ? source.slice(prefix.length) : "";
    const ownedLegacyHelper = /^src\/client\/core\/[A-Za-z_$][A-Za-z0-9_$]*(?:Model|State|Controller)\.js$/u.test(relative)
      && ownedCoreHelpers.has(path.posix.basename(relative)) && path.posix.basename(relative) !== "UiController.js";
    const assetPath = relative.slice("src/client/assets/".length);
    const ownedLegacyAsset = /^src\/client\/assets\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.(?:css|svg|png|webp|woff2?|ttf|vrm)$/u.test(relative)
      && ownedAssets.has(assetPath);
    const fixture = /^src\/client\/components\/(?:[A-Za-z0-9_-]+\/)+(?:test-corpus|fixtures)\/[A-Za-z0-9_.-]+\.(?:docx|xlsx|pptx|pdf|odt|ods|odp|csv|tsv|html|txt)$/u.test(relative);
    const binaryVendor = relative.startsWith("src/client/vendor/") && /\.(?:woff2?|ttf|wasm|png|svg|webp)$/u.test(relative);
    const ownedFixture = fixture && ownedFixtures.has(path.posix.basename(relative));
    if (source.length > 512 || !/^[A-Za-z0-9_./-]+$/u.test(relative)
      || relative.split("/").some(part => !part || part === "." || part === "..")
      || (!/\.(?:js|mjs|json|md|css|html|txt|svg|png|webp|wasm|woff2?|ttf)$/u.test(relative) && !ownedFixture && !ownedLegacyAsset)
      || fixture && !ownedFixture || binaryVendor && !ownedVendors.has(path.posix.basename(relative))
      || !(relative.startsWith("src/client/components/") || relative.startsWith("src/client/vendor/")
        || relative.startsWith("src/server/rpc/") || relative.startsWith("src/server/services/")
        || relative.startsWith("tests/") || /^src\/client\/[a-z0-9-]+-layout\.js$/u.test(relative) || ownedLegacyHelper || ownedLegacyAsset)
      || relative.startsWith("src/client/components/app-shell/")
      || /(?:^|\/)DesktopComponentBase\.js$/u.test(relative)) throw new Error("INVALID_APP_REPLACED_SOURCE");
  }
  return [...value].sort();
}
export async function readApplicationPackages(root) {
  const appsRoot = path.join(root, "subsystems/web-runtime/apps");
  const packages = [], ids = new Set(), routes = new Set();
  // Compare each package against the canonical apps root, so a symlink above
  // the repository (e.g. a release snapshot under a symlinked .runtime) is not
  // mistaken for a symlinked package directory.
  const canonicalAppsRoot = await realpath(appsRoot);
  for (const directory of (await readdir(appsRoot, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!directory.isDirectory()) continue;
    const packageRoot = path.join(appsRoot, directory.name);
    let text;
    try { text = await readFile(path.join(packageRoot, "app.json"), "utf8"); }
    catch (error) { if (error.code === "ENOENT") continue; throw error; }
    if (Buffer.byteLength(text) > 65536) throw new Error(`APP_MANIFEST_TOO_LARGE: ${directory.name}`);
    const manifest = JSON.parse(text);
    const known = ["schemaVersion", "id", "kind", ...identityKeys, "launch", "entrypoints", "docs", "backend", "permissions", "dependencies", "contributions", "replaces"];
    if (Object.keys(manifest).some(key => !known.includes(key)) || manifest.schemaVersion !== 1
      || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u.test(manifest.id || "")
      || !["app", "shell", "extension"].includes(manifest.kind)
      || typeof manifest.name !== "string" || !manifest.name.trim() || ids.has(manifest.id)) throw new Error(`INVALID_OR_DUPLICATE_APP_MANIFEST: ${directory.name}`);
    ids.add(manifest.id);
    if (!validSearchWords(manifest.searchWords)) throw new Error(`INVALID_APP_SEARCH_WORDS: ${manifest.id}`);
    const canonicalRoot = await realpath(packageRoot);
    if (canonicalRoot !== path.join(canonicalAppsRoot, directory.name)) throw new Error(`APP_PACKAGE_SYMLINK: ${directory.name}`);
    const source = relative => `subsystems/web-runtime/apps/${directory.name}/${relative}`;
    const validateFile = async (relative, prefix) => {
      if (typeof relative !== "string" || !relative.startsWith(`${prefix}/`) || relative.includes("\\")
        || path.posix.normalize(relative) !== relative || relative.includes("\0")) throw new Error(`INVALID_APP_SOURCE: ${directory.name}:${relative}`);
      const canonical = await realpath(path.join(packageRoot, relative));
      if (!canonical.startsWith(`${canonicalRoot}${path.sep}`) || !(await stat(canonical)).isFile()) throw new Error(`APP_SOURCE_ESCAPES_PACKAGE: ${relative}`);
      return source(relative);
    };
    const ownedCoreHelpers = new Set(), ownedAssets = new Set(), ownedVendors = new Set(), ownedFixtures = new Set();
    for (const legacy of Array.isArray(manifest.replaces) ? manifest.replaces : []) {
      if (typeof legacy === "string" && legacy.startsWith("subsystems/web-runtime/apps/system-ui-server/src/client/core/")) {
        const name = path.posix.basename(legacy);
        await validateFile(`src/client/${name}`, "src/client");
        ownedCoreHelpers.add(name);
      }
      if (typeof legacy === "string" && legacy.startsWith("subsystems/web-runtime/apps/system-ui-server/src/client/assets/")) {
        const assetPath = legacy.slice("subsystems/web-runtime/apps/system-ui-server/src/client/assets/".length);
        await validateFile(`assets/${assetPath}`, "assets");
        ownedAssets.add(assetPath);
      }
      if (typeof legacy === "string" && legacy.startsWith("subsystems/web-runtime/apps/system-ui-server/src/client/vendor/") && /\.(?:woff2?|ttf|wasm|png|svg|webp)$/u.test(legacy)) {
        const name = path.posix.basename(legacy); await validateFile(`src/client/vendor/${name}`, "src/client/vendor"); ownedVendors.add(name);
      }
      if (typeof legacy === "string" && /\/components\/.*\/(?:test-corpus|fixtures)\//u.test(legacy)) {
        const name = path.posix.basename(legacy); await validateFile(`tests/fixtures/${name}`, "tests/fixtures"); ownedFixtures.add(name);
      }
    }
    validateReplacedSources(manifest.replaces, { ownedCoreHelpers, ownedAssets, ownedVendors, ownedFixtures });
    const docsSource = await validateFile(manifest.docs, "docs");
    if (!manifest.docs.endsWith(".md")) throw new Error("APP_DOCS_MUST_BE_MARKDOWN");
    if (!Array.isArray(manifest.permissions) || manifest.permissions.some(permission => typeof permission !== "string")) throw new Error("INVALID_APP_PERMISSIONS");
    if (!manifest.backend || !["none", "session", "proxy"].includes(manifest.backend.mode)) throw new Error("INVALID_APP_BACKEND");
    if (Object.keys(manifest.backend).some(key=>!["mode","sharedServices","startPolicy"].includes(key))
      || manifest.backend.sharedServices && (!Array.isArray(manifest.backend.sharedServices) || manifest.backend.sharedServices.some(name=>typeof name !== "string" || !/^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(name)))
      || manifest.backend.startPolicy && !["on-demand","session"].includes(manifest.backend.startPolicy)
      || manifest.backend.sharedServices && new Set(manifest.backend.sharedServices).size !== manifest.backend.sharedServices.length) throw new Error("INVALID_APP_BACKEND_POLICY");
    if (manifest.kind === "app" && !validMiniSize(manifest.launch?.mini)) throw new Error(`INVALID_APP_MINI_SIZE: ${manifest.id}`);
    if (manifest.kind === "app" && !validWindowSpec(manifest.launch?.window)) throw new Error(`INVALID_APP_WINDOW: ${manifest.id}`);
    const entrypoints = [];
    const entries = manifest.kind === "app" ? { main: manifest.launch } : manifest.entrypoints || {};
    for (const [name, entry] of Object.entries(entries).sort(([a], [b]) => a.localeCompare(b))) {
      const transient = entry?.mode === "transient";
      if (!entry || !["component", "transient"].includes(entry.mode)
        || (transient ? manifest.kind !== "app" || !/^[a-z][a-z0-9_]{0,63}$/u.test(entry.surface || "")
          || entry.route !== undefined || entry.layout !== undefined
          : !/^\/[a-zA-Z0-9/_-]+$/u.test(entry.route || "") || routes.has(entry.route) || entry.surface !== undefined)
        || !/^[a-zA-Z_$][a-zA-Z0-9_$]*$/u.test(entry.component?.export || "")) throw new Error(`INVALID_OR_DUPLICATE_APP_ENTRYPOINT: ${manifest.id}:${name}`);
      if (!transient) routes.add(entry.route);
      const layoutSource = transient ? null : await validateFile(entry.layout, "src/client");
      const componentSource = await validateFile(entry.component.module, "src/client/components");
      if ((!transient && !entry.layout.endsWith(".js")) || !entry.component.module.endsWith(".js")) throw new Error("APP_ENTRYPOINT_MUST_BE_MODULE");
      entrypoints.push({ name, route: entry.route || null, layoutSource, componentSource, component: entry.component.export,
        layoutUrl: transient ? null : `/app-packages/${directory.name}/${entry.layout}`, componentUrl: `/app-packages/${directory.name}/${entry.component.module}` });
    }
    if (manifest.kind === "app" && entrypoints.length !== 1) throw new Error("APP_LAUNCH_REQUIRED");
    const contributions = [], contributionIds = new Set();
    if (manifest.contributions !== undefined && (!Array.isArray(manifest.contributions) || manifest.contributions.length > 64)) throw new Error("INVALID_APP_CONTRIBUTIONS");
    for (const item of manifest.contributions || []) {
      if (!item || item.kind !== "component" || !/^[a-z][a-z0-9-]{0,63}$/u.test(item.id || "") || contributionIds.has(item.id)
        || Object.keys(item).some(key => !["kind", "id", "entry", "host"].includes(key))
        || !/^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(item.entry?.export || "")
        || Object.keys(item.entry).some(key => !["module", "export"].includes(key))
        || item.host !== undefined && !/^shell:[a-z][a-z0-9_]{0,63}$/u.test(item.host)) throw new Error("INVALID_APP_COMPONENT_CONTRIBUTION");
      contributionIds.add(item.id);
      const componentSource = await validateFile(item.entry.module, "src/client/components");
      if (!item.entry.module.endsWith(".js")) throw new Error("APP_ENTRYPOINT_MUST_BE_MODULE");
      contributions.push({ kind: item.kind, id: item.id, ...(item.host ? { host: item.host } : {}),
        entry: { component: item.entry.export, componentSource, componentUrl: `/app-packages/${directory.name}/${item.entry.module}` } });
    }
    contributions.sort((a, b) => a.id.localeCompare(b.id));
    const registry = manifest.kind === "app" ? {
      id: manifest.id, ...Object.fromEntries(identityKeys.filter(key => manifest[key] !== undefined).map(key => [key, manifest[key]])),
      launchMode: manifest.launch.mode, component: manifest.launch.component.export, route: manifest.launch.route || null,
      ...(manifest.launch.mode === "transient" ? { launchSurface: manifest.launch.surface } : {}),
      ...Object.fromEntries(launchKeys.filter(key => manifest.launch[key] !== undefined).map(key => [key === "policy" ? "launchPolicy" : key, manifest.launch[key]])),
      package: directory.name, packageSource: source("app.json"), componentSource: entrypoints[0].componentSource,
      layoutSource: entrypoints[0].layoutSource, docsSource
    } : null;
    const descriptor={ id: manifest.id, kind: manifest.kind, package: directory.name, manifestSource: source("app.json"),
      docsSource, entrypoints, registry, backend: manifest.backend, permissions: manifest.permissions,
      dependencies: manifest.dependencies || [], contributions };
    descriptor.backendModules=await extractApplicationBackend(root,descriptor);
    packages.push(descriptor);
  }
  return packages.sort((a, b) => a.id.localeCompare(b.id));
}
