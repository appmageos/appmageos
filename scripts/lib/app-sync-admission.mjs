import {isDeepStrictEqual} from "node:util";
import {readPackageProjection} from "./scoped-agent-contracts.mjs";

// Compare only the selected app's metadata. Unrelated uncommitted packages
// must not force deployment, and generated source must never be evaluated.
export function assertPackageLoaderAdmission(installedText, sourceText, appId) {
  const source=readPackageProjection(sourceText,"APPLICATION_PACKAGES");
  const desired=source.find(row=>row.id===appId);
  if(!desired) throw new Error("APP_PACKAGE_PROJECTION_NOT_FOUND");
  let observed;
  try {observed=readPackageProjection(installedText,"APPLICATION_PACKAGES").find(row=>row.id===appId);}
  catch { /* fail closed for missing, malformed or executable projection */ }
  if(!observed || !isDeepStrictEqual(observed,desired)) {
    throw new Error(`APP_PACKAGE_LOADER_NOT_ADMITTED: ${appId}; first migration or launch metadata changes require --shared-component-api under a whole-instance sync reservation`);
  }
}
