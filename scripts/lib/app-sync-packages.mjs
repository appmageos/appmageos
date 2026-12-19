// Package roots are admitted by staged manifest ownership, not source-folder
// guesses or a second hand-maintained app/shell allowlist.
export function admittedSyncPackages(plan, manifests) {
  const rows = [], ids = new Set();
  for (const { file, manifest } of manifests) {
    const match = /^\/usr\/share\/appmage\/web-runtime\/apps\/([A-Za-z0-9_-]+)\/app\.json$/u.exec(file.destination || "");
    if (!match || file.source !== `subsystems/web-runtime/apps/${match[1]}/app.json`
      || typeof manifest.id !== "string" || ids.has(manifest.id)
      || (file.kind === "application" ? manifest.id !== plan.appId
        : file.kind !== "shared" || !plan.sharedComponentApi || manifest.kind !== "shell")) throw new Error("INVALID_APP_PACKAGE_SCOPE");
    ids.add(manifest.id);
    rows.push({ id: manifest.id, kind: manifest.kind, root: file.destination.slice(0, -"/app.json".length), application: file.kind === "application" });
  }
  if (rows.filter(row => row.application).length !== 1) throw new Error("INVALID_APP_PACKAGE_SCOPE");
  return rows;
}

export function isAdmittedAgentGuide(file, sharedComponentApi) {
  const prefix = "project/docs/ai-agent/";
  const name = typeof file.source === "string" && file.source.startsWith(prefix) ? file.source.slice(prefix.length) : "";
  return Boolean(sharedComponentApi && file.kind === "shared" && /^[A-Za-z0-9_-]+\.(?:json|md)$/u.test(name)
    && file.destination === `/usr/share/doc/appmage/ai-agent/${name}`);
}
