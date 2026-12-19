// Source-derived deployment plan. No application catalog or callback inference.
import { readFile, realpath, readdir } from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {extractApplicationBackend} from "./app-package-backends.mjs";
import {validateReplacedSources} from "./app-package-manifests.mjs";
import {readPackageProjection} from "./scoped-agent-contracts.mjs";
import { readAgentSources, CATALOGUE_PATH } from "./agent-catalogue-sources.mjs";
const exec = promisify(execFile);
const core = "subsystems/web-runtime/apps/system-ui-server";
const sharedRoots = [
  `${core}/config.js`,
  `${core}/src/client/assets/themes.css`,
  `${core}/src/client/core/ComponentManager.js`,
  `${core}/src/client/core/UiController.js`,
  `${core}/src/server/services/UiControllerService.js`,
  `${core}/src/server/rpc/UiControllerRpc.js`,
  `${core}/src/server/rpc/OSConfigurationRpc.js`,
  `${core}/src/server/services/DesktopAppRegistryService.js`,
  `${core}/src/server/services/OSDesktopInitService.js`,
  `${core}/src/server/application-backends.generated.js`,
  `${core}/src/server/helpers/app-package-assets.js`,
  `${core}/src/client/index.html`,
  `${core}/src/bin/ui-readiness.js`,
  `${core}/src/client/core/application-packages.generated.js`,
  "subsystems/web-runtime/packages/app-sdk/package.json",
  "subsystems/web-runtime/packages/app-sdk/index.js",
  "subsystems/web-runtime/packages/app-sdk/src/client/index.js",
  "subsystems/web-runtime/packages/app-sdk/src/server/index.js",
  "subsystems/web-runtime/apps/user-session-server/src/session/ServiceRegistry.js",
  "subsystems/web-runtime/apps/user-session-server/src/session/RpcRouter.js",
  "subsystems/web-runtime/apps/user-session-server/src/session/ApplicationBackends.js",
  "subsystems/web-runtime/apps/user-session-server/src/session/services.js",
  "subsystems/web-runtime/apps/user-session-server/src/session/SessionServer.js",
  "subsystems/web-runtime/apps/user-session-server/src/gateway/GatewayServer.js",
  "subsystems/web-runtime/apps/user-session-server/src/gateway/index.js"
];
export async function createAppSyncPlan(root, appId, { sharedComponentApi = false } = {}) {
  root = await realpath(root);
  const require = createRequire(path.join(root, core, "package.json"));
  const { parse } = require("@babel/parser");
  const catalog = await readAgentSources(root, "apps");
  // Parse the same generated JSON projection consumed by the common loader.
  // Never import an application or maintain a second shell deployment list.
  let packages = [];
  const projectionPath = `${core}/src/client/core/application-packages.generated.js`;
  let projection;
  try { projection = await readFile(path.join(root, projectionPath), "utf8"); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  if (projection !== undefined) packages = readPackageProjection(projection, "APPLICATION_PACKAGES");
  const shellPackages = packages.filter(item => item.kind === "shell");
  const selectedShell = shellPackages.find(item => item.id === appId);
  // Internal normalized plan input only; shell packages remain absent from
  // BUILTIN_APPS and the launchable application contract.
  const shellEntry = selectedShell?.entrypoints?.[0];
  const app = catalog.apps.find(item => item.id === appId) || (shellEntry ? {
    id: selectedShell.id, package: { name: selectedShell.package },
    component: { name: shellEntry.component, source: shellEntry.componentSource },
    layout: { source: shellEntry.layoutSource }, launch: { mode: "component" }
  } : null);
  if (!app?.package?.name || !app?.component?.source || (!app.layout?.source && app.launch?.mode !== "transient")) throw new Error(`APP_NOT_FOUND_OR_NOT_WEB_NATIVE: ${appId}`);
  const pending = [app.component.source, app.layout?.source].filter(Boolean);
  const packagePrefix = app.package ? `subsystems/web-runtime/apps/${app.package.name}/` : null;
  const packageManifest = packagePrefix ? JSON.parse(await readFile(path.join(root, packagePrefix, "app.json"), "utf8")) : null;
  const backend = packageManifest ? await extractApplicationBackend(root,{package:app.package.name,backend:packageManifest.backend}) : null;
  const sharedHost = packageManifest?.contributions?.some(item => item.kind === "component" && item.host);
  async function ownedFiles(directory) {
      for (const entry of (await readdir(path.join(root, directory), { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
        if (["node_modules", ".git", ".runtime"].includes(entry.name)) continue;
        // Derived RPC siblings are compiled from admitted source snapshots.
        // A stale ignored sibling is never a source/deployment input.
        if (entry.name.endsWith(".transpiled.mjs")) continue;
        if (entry.isSymbolicLink()) throw new Error(`APP_SYNC_SYMLINK_UNSUPPORTED: ${directory}/${entry.name}`);
        const relative = `${directory}/${entry.name}`;
        if (entry.isDirectory()) await ownedFiles(relative);
        else if (entry.isFile()) pending.push(relative);
      }
  }
  if (packagePrefix) {
    await ownedFiles(packagePrefix.slice(0, -1));
  }
  const admittedPackagePrefixes = new Set(packagePrefix ? [packagePrefix] : []);
  const agentDocsPrefix = "project/docs/ai-agent/", agentDocSources = new Set();
  if (sharedComponentApi) {
    pending.push(...sharedRoots);
    const guideManifest = JSON.parse(await readFile(path.join(root, agentDocsPrefix, "manifest.json"), "utf8"));
    for (const name of ["manifest.json", ...guideManifest.topics.map(topic => topic.path)]) {
      if (!/^[A-Za-z0-9_-]+\.(?:json|md)$/u.test(name)) throw new Error("INVALID_AGENT_GUIDE_SOURCE");
      agentDocSources.add(`${agentDocsPrefix}${name}`);
    }
    pending.push(...agentDocSources);
    for (const descriptor of shellPackages) {
      const prefix = `subsystems/web-runtime/apps/${descriptor.package}/`;
      if (!/^[a-zA-Z0-9_-]+$/u.test(descriptor.package || "")) throw new Error("INVALID_APPLICATION_PACKAGE_PROJECTION");
      admittedPackagePrefixes.add(prefix);
      if (prefix !== packagePrefix) await ownedFiles(prefix.slice(0, -1));
    }
  }
  const sources = new Map(), installedDependencies = new Set();
  const safeSource = async relative => {
    const resolved = await realpath(path.join(root, relative));
    if (!resolved.startsWith(`${root}${path.sep}`)) throw new Error(`SOURCE_ESCAPES_REPOSITORY: ${relative}`);
    return path.relative(root, resolved).split(path.sep).join("/");
  };
  while (pending.length) {
    const relative = await safeSource(pending.shift());
    if (sources.has(relative)) continue;
    // Existing daemon/runtime-kit dependencies are not part of an app deployment.
    if (!relative.startsWith(`${core}/`) && !relative.startsWith("subsystems/web-runtime/packages/app-sdk/")
      && !(sharedComponentApi && sharedRoots.includes(relative)) && !agentDocSources.has(relative) && ![...admittedPackagePrefixes].some(prefix => relative.startsWith(prefix))) { installedDependencies.add(relative); continue; }
    const content = await readFile(path.join(root, relative));
    sources.set(relative, { source: relative, destination: agentDocSources.has(relative)
      ? `/usr/share/doc/appmage/ai-agent/${relative.slice(agentDocsPrefix.length)}`
      : `/usr/share/appmage/web-runtime/${relative.slice("subsystems/web-runtime/".length)}`,
      sha256: createHash("sha256").update(content).digest("hex") });
    if (!/\.(?:js|mjs)$/u.test(relative)) continue;
    const ast = parse(content.toString(), { sourceType: "module", plugins: ["decorators-legacy"] });
    const imports = [], managedImports = [];
    const visit = node => {
      if (!node || typeof node !== "object") return;
      if (["ImportDeclaration", "ExportNamedDeclaration", "ExportAllDeclaration"].includes(node.type) && node.source) imports.push(node.source.value);
      if (node.type === "CallExpression" && node.callee?.type === "Import" && node.arguments?.[0]?.type === "StringLiteral") imports.push(node.arguments[0].value);
      // Existing ComponentManager fallback: slash-qualified literal keys cannot
      // be manifest root export names, and resolve to /components/<key>.js.
      // An override/spread or dynamic key is unknown, never guessed.
      if (node.type === "CallExpression" && node.callee?.type === "MemberExpression" && !node.callee.computed
        && node.callee.object?.type === "ThisExpression" && node.callee.property?.name === "createManagedComponent") {
        const key = node.arguments?.[0], config = node.arguments?.[2];
        if (key?.type === "StringLiteral" && /^[A-Za-z_$][A-Za-z0-9_$-]*(?:\/[A-Za-z_$][A-Za-z0-9_$-]*)+$/u.test(key.value)
          && config?.type === "ObjectExpression" && config.properties.every(property => property.type === "ObjectProperty" && !property.computed && (property.key?.name || property.key?.value) !== "module"))
          managedImports.push(`${core}/src/client/components/${key.value}.js`);
      }
      // Explicit managed-component module URLs are source dependencies, not
      // guessed callbacks or a second per-app deployment registry. Match only
      // the existing `module: new URL("./...", import.meta.url).href` contract.
      if (node.type === "ObjectProperty" && !node.computed && (node.key?.name || node.key?.value) === "module") {
        const url = node.value?.type === "MemberExpression" && !node.value.computed && node.value.property?.name === "href" ? node.value.object : null;
        const base = url?.arguments?.[1];
        if (url?.type === "NewExpression" && url.callee?.type === "Identifier" && url.callee.name === "URL"
          && url.arguments?.[0]?.type === "StringLiteral" && url.arguments[0].value.startsWith(".")
          && base?.type === "MemberExpression" && !base.computed && base.property?.name === "url"
          && base.object?.type === "MetaProperty" && base.object.meta?.name === "import" && base.object.property?.name === "meta") imports.push(url.arguments[0].value);
      }
      for (const [key, value] of Object.entries(node)) if (!["loc", "start", "end", "extra"].includes(key)) {
        if (Array.isArray(value)) value.forEach(visit); else if (value && typeof value === "object") visit(value);
      }
    };
    visit(ast.program);
    const packageTest = [...admittedPackagePrefixes].some(prefix => relative.startsWith(`${prefix}tests/`));
    if (!packageTest) pending.push(...managedImports);
    for (const importedUrl of imports) {
      // Browser cache-version query/fragment is module identity, not a filename.
      // Only relative source imports are traversed, still bounded by safeSource.
      const specifier = importedUrl.startsWith(".") ? importedUrl.split(/[?#]/u)[0] : importedUrl;
      if (relative.endsWith("/session/services.js") && specifier.startsWith(".")) {
        const dependency=path.posix.normalize(path.posix.join(path.posix.dirname(relative),specifier));
        if (sharedRoots.includes(dependency)) pending.push(dependency);
        else installedDependencies.add(dependency);
        continue;
      }
      // Ship app-owned tests, but never turn their backend fixtures/imports
      // into production deployment authority for another app or shared daemon.
      if (packageTest) {
        installedDependencies.add(specifier.startsWith(".") ? path.posix.normalize(path.posix.join(path.posix.dirname(relative), specifier)) : specifier);
        continue;
      }
      if (specifier.startsWith(".")) pending.push(path.posix.normalize(path.posix.join(path.posix.dirname(relative), specifier)));
      else if (specifier === "@appmage/app-sdk" || specifier.startsWith("@appmage/app-sdk/")) {
        const sdk = "subsystems/web-runtime/packages/app-sdk";
        const manifest = JSON.parse(await readFile(path.join(root, sdk, "package.json"), "utf8"));
        const key = specifier === "@appmage/app-sdk" ? "." : `.${specifier.slice("@appmage/app-sdk".length)}`;
        const entry = manifest.exports?.[key];
        const targets = typeof entry === "string" ? [entry] : [entry?.default, entry?.browser].filter(Boolean);
        if (!targets.length) throw new Error(`SDK_EXPORT_NOT_FOUND: ${specifier}`);
        pending.push(`${sdk}/package.json`);
        for (const target of targets) {
          if (typeof target !== "string" || !/^\.\/[a-zA-Z0-9_./-]+\.js$/u.test(target) || target.split("/").includes("..")) throw new Error(`SDK_EXPORT_INVALID: ${specifier}`);
          pending.push(`${sdk}/${target.slice(2)}`);
        }
      }
      else installedDependencies.add(specifier);
    }
  }
  const { stdout } = await exec("git", ["diff", "HEAD", "--name-only"], { cwd: root });
  const dirty = new Set(stdout.trim().split("\n"));
  const { stdout: declaredText } = await exec("git", ["ls-files"], { cwd: root });
  const declared = new Set(declaredText.trim().split("\n"));
  const ownedCoreHelpers = new Set([...sources.keys()].filter(source => packagePrefix && path.posix.dirname(source) === `${packagePrefix}src/client`).map(source => path.posix.basename(source)));
  const ownedAssets = new Set([...sources.keys()].filter(source => packagePrefix && source.startsWith(`${packagePrefix}assets/`)).map(source => source.slice(`${packagePrefix}assets/`.length)));
  const ownedVendors = new Set([...sources.keys()].filter(source => packagePrefix && source.startsWith(`${packagePrefix}src/client/vendor/`)).map(source => path.posix.basename(source)));
  const ownedFixtures = new Set([...sources.keys()].filter(source => packagePrefix && path.posix.dirname(source) === `${packagePrefix}tests/fixtures`).map(source => path.posix.basename(source)));
  const obsolete = new Set(validateReplacedSources(packageManifest?.replaces, { ownedCoreHelpers, ownedAssets, ownedVendors, ownedFixtures }));
  if (packagePrefix) {
    // Every migrated package declares exact durable cleanup ownership. A Git
    // rename/deleted sibling is not authority to remove another package's code.
    for(const source of [...obsolete]) if(source.startsWith(`${core}/src/server/rpc/`)) obsolete.add(`${source}.transpiled.mjs`);
  }
  const files = [], requiredShared = [], sharedDependencies = [];
  for (const item of [...sources.values()].sort((a, b) => a.source.localeCompare(b.source))) {
    const owned = item.source.startsWith(packagePrefix);
    item.kind = owned ? "application" : "shared";
    if (owned || sharedComponentApi) files.push(item);
    else {
      installedDependencies.add(item.source);
      sharedDependencies.push(item);
      if (dirty.has(item.source) || !declared.has(item.source)) requiredShared.push(item.source);
    }
  }
  return { schemaVersion: 1, appId, ...(app.package ? {package:app.package.name} : {}), source: CATALOGUE_PATH, sharedComponentApi,
    files, requiredShared, sharedDependencies,
    obsolete: [...obsolete].sort().map(source => ({ source, destination: `/usr/share/appmage/web-runtime/${source.slice("subsystems/web-runtime/".length)}` })),
    undeclared: files.filter(item => !declared.has(item.source)).map(item => item.source),
    coverage: { ownership: "package-derived", dynamicDependencies: "not-detected",
      backend: packageManifest?.backend?.mode === "none" ? "no-private-backend"
        : packageManifest?.backend?.mode === "proxy" ? "unsupported-proxy-backend"
        : packageManifest?.backend?.mode === "session" ? backend.coverage.length ? "partial-backend-descriptors" : "package-lazy"
        : app.rpc?.length ? "pending-backend-descriptors" : "not-detected" },
    requiresSessionRefresh: packageManifest?.kind === "shell" || packageManifest?.backend?.mode === "session" || app.launch?.mode === "transient" || Boolean(sharedHost),
    ...(packageManifest?.kind === "shell" || app.launch?.mode === "transient" || sharedHost ? { requiresTransientHostRefresh: true } : {}),
    installedDependencies: [...installedDependencies].sort(),
    refresh: sharedComponentApi ? "session-backend-and-shell"
      : app.launch?.mode === "transient" ? "shared-transient-host-refresh-required" : "close-and-relaunch-owned-app",
    notes: ["Ownership derives from app.json through the common generated package descriptors.", "No OS build, compositor restart or unrelated app deployment."] };
}
