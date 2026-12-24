import { APPLICATION_PACKAGES } from "./application-packages.generated.js";

// Pure metadata lookup: auxiliary app-owned surfaces use the same loader as
// app roots. No app import, framework bootstrap or second component registry.
export function resolveComponentModuleUrl(type, moduleUrl = null, catalog = APPLICATION_PACKAGES) {
  if (moduleUrl) return moduleUrl;
  const entries = catalog.flatMap(app => [...(app.entrypoints || []),
    ...(app.contributions || []).filter(item => item.kind === "component").map(item => item.entry)]);
  const matches = new Set(entries.filter(entry => entry.component === type).map(entry => entry.componentUrl));
  if (matches.size > 1) throw new Error(`AMBIGUOUS_COMPONENT_MODULE: ${type}; supply its package-local module URL`);
  return matches.size ? [...matches][0] : `/components/${type}.js`;
}

/** Whether an app package declares this component (the shell's overlay address names only declared ones). */
export function isDeclaredComponent(type, catalog = APPLICATION_PACKAGES) {
  return catalog.some(app => [...(app.entrypoints || []), ...(app.contributions || []).filter(item => item.kind === "component").map(item => item.entry)]
    .some(entry => entry.component === type));
}

export function isHostedAppComponent(type, host, catalog = APPLICATION_PACKAGES) {
  // A host's own children retain their existing construction/cache lifetime.
  // Only independently owned app contributions are deferred until activation.
  return catalog.some(app => app.kind !== "shell" && (app.contributions || []).some(item => item.kind === "component" && item.host === host && item.entry.component === type));
}
