export function readPackageProjection(text, exportName) {
  if (!["APPLICATION_PACKAGES","APPLICATION_BACKENDS"].includes(exportName)
    || typeof text !== "string" || Buffer.byteLength(text) > 1024 * 1024) throw new Error("INVALID_PACKAGE_PROJECTION");
  const match=new RegExp(`^//[^\\n]*\\nexport const ${exportName} = ([\\s\\S]*);\\n$`,"u").exec(text);
  if(!match) throw new Error("INVALID_PACKAGE_PROJECTION");
  const rows=JSON.parse(match[1]);
  if(!Array.isArray(rows) || rows.some(row=>!row || typeof row.id !== "string" || typeof row.package !== "string")
    || new Set(rows.map(row=>row.id)).size !== rows.length) throw new Error("INVALID_PACKAGE_PROJECTION");
  return rows;
}
// Generated module data only: parse its JSON initializer, never import code.
export function mergeScopedPackageProjection(installedText, sourceText, {appId,appIds=[appId],exportName}) {
  if (!["APPLICATION_PACKAGES","APPLICATION_BACKENDS"].includes(exportName)) throw new Error("INVALID_PACKAGE_PROJECTION");
  const read=text=>readPackageProjection(text,exportName);
  const source=read(sourceText), installed=installedText ? read(installedText) : [];
  if(!Array.isArray(appIds) || !appIds.length || appIds.some(id=>typeof id!=="string") || new Set(appIds).size!==appIds.length) throw new Error("INVALID_PACKAGE_PROJECTION_SCOPE");
  const admitted=new Set(appIds), selected=source.filter(row=>admitted.has(row.id));
  if(exportName === "APPLICATION_PACKAGES" && selected.length !== admitted.size) throw new Error("APP_PACKAGE_PROJECTION_NOT_FOUND");
  const rows=[...installed.filter(row=>!admitted.has(row.id)),...selected].sort((a,b)=>a.id.localeCompare(b.id));
  if(new Set(rows.map(row=>row.package)).size !== rows.length) throw new Error("APP_PACKAGE_PROJECTION_COLLISION");
  return `${sourceText.slice(0,sourceText.indexOf("\n"))}\nexport const ${exportName} = ${JSON.stringify(rows,null,2)};\n`;
}
/**
 * One app synced to a machine (just sync-app): its part of the installed agent catalogue is
 * replaced from the newly generated one, and every other app keeps what is installed (their
 * code on the machine is unchanged). Its part: its app record and UI, the RPCs and shell
 * features from the files deployed, and the catalogue entries for them (its app commands,
 * guides and RPCs). Returns the new catalogue document.
 */
export function mergeScopedCatalogue(installedDocument, sourceDocument, { appId, packageKind = "app", deployedSources }) {
  for (const document of [installedDocument, sourceDocument]) {
    for (const kind of ["apps", "rpc", "ui", "cli"]) if (!document?.sources?.[kind]) throw new Error(`MISSING_CATALOGUE_SOURCE: ${kind}`);
  }
  const next = structuredClone(installedDocument);
  const installed = next.sources, source = sourceDocument.sources;
  const app = source.apps.apps.find(item => item.id === appId);
  if (!app && packageKind !== "shell") throw new Error("APP_CONTRACT_NOT_FOUND");
  if (app) installed.apps.apps = [...installed.apps.apps.filter(item => item.id !== appId), app].sort((a, b) => a.id.localeCompare(b.id));
  const staticUi = source.ui.static.find(item => item.appId === appId);
  installed.ui.static = [...(installed.ui.static || []).filter(item => item.appId !== appId), ...(staticUi ? [staticUi] : [])].sort((a, b) => a.appId.localeCompare(b.appId));
  const touched = new Set(deployedSources);
  for (const kind of ["commands", "states"]) {
    const selected = (source.ui.shellFeatures?.[kind] || []).filter(item => touched.has(item.source));
    if (!selected.length && !installed.ui.shellFeatures) continue;
    const replaced = new Set(selected.map(item => `${item.component}:${item.id}`));
    installed.ui.shellFeatures ||= { commands: [], states: [], coverage: "source-derived-partial" };
    installed.ui.shellFeatures[kind] = [...(installed.ui.shellFeatures[kind] || []).filter(item =>
      !touched.has(item.source) && !replaced.has(`${item.component}:${item.id}`)), ...selected]
      .sort((a,b)=>a.id.localeCompare(b.id) || a.source.localeCompare(b.source));
  }
  const deployedRpcs = source.rpc.methods.filter(item => touched.has(item.source));
  const replacedRpcIds = new Set(deployedRpcs.map(item => item.id));
  const removedRpcIds = new Set(installed.rpc.methods.filter(item => touched.has(item.source) || replacedRpcIds.has(item.id)).map(item => item.id));
  installed.rpc.methods = [...installed.rpc.methods.filter(item => !removedRpcIds.has(item.id)), ...deployedRpcs].sort((a, b) => a.id.localeCompare(b.id));
  // The catalogue entries for what moved: this app's commands and guides, and those RPCs.
  const scoped = entry => (entry.app === appId && (entry.source === "app-command" || entry.kind === "guide"))
    || (entry.source === "rpc" && (removedRpcIds.has(entry.id.slice(4)) || replacedRpcIds.has(entry.id.slice(4))));
  next.entries = [...(next.entries || []).filter(entry => !scoped(entry)), ...(sourceDocument.entries || []).filter(scoped)];
  if (app) next.apps = [...(next.apps || []).filter(item => item.id !== appId), ...(sourceDocument.apps || []).filter(item => item.id === appId)];
  return next;
}
