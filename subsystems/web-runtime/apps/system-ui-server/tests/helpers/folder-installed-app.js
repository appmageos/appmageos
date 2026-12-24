// An app as earlier releases installed it from a folder: files in its version folder, no package record.
// Nothing installs this way any more; computers still have such apps, so they must keep working.
import path from "node:path";
import { cp, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { withFileLock, writeJsonAtomic } from "../../../user-session-server/src/runtime-kit/index.js";
import { TRUST_LEVELS, appDataFolder, appsRoot, checkManifest, generationOf, registerPermissions, runtimeAvailable, summary } from "../../src/server/creations/AppPackages.js";

const KEEP_VERSIONS = 3;
const problem = (code, error, extra = {}) => Object.assign(new Error(error), { code, ...extra });
const readJson = async (file) => JSON.parse(await readFile(file, "utf8"));
const readState = (home, id) => readJson(path.join(appsRoot(home), id, "state.json")).catch(() => null);

/**
 * Install (or update) from a folder. Atomic: the new version is copied in full before `state.json` points at it;
 * the previous version stays for rollback. The data folder is created once and never replaced.
 * @param {{ home: string, folder: string, trust: string, grants?: string[] }} input
 */
export async function installPackage({ home, folder, trust, grants = [], gate = null }) {
  if (!TRUST_LEVELS.includes(trust)) throw problem("INVALID_TRUST", `trust: one of ${TRUST_LEVELS.join(", ")} (system apps come with the OS image).`);
  let raw;
  try { raw = await readJson(path.join(folder, "app.json")); } catch (error) {
    throw problem("INVALID_PACKAGE", error.code === "ENOENT" ? `app.json is missing in ${folder}.` : `app.json is not valid JSON: ${error.message}`);
  }
  const { errors, manifest } = checkManifest(raw, { grants });
  if (errors.length) throw problem("INVALID_PACKAGE", `The package is not valid: ${errors.join(" ")}`, { errors });
  const runtime = runtimeAvailable(manifest);
  if (!runtime.ok) throw problem(runtime.code, runtime.error);
  const root = path.join(appsRoot(home), manifest.id);
  return withFileLock(root, () => installFolder({ home, folder, trust, gate, manifest, root }));
}

async function installFolder({ home, folder, trust, gate, manifest, root }) {
  const existing = await readState(home, manifest.id);
  if (existing?.publisher) throw problem("ID_TAKEN", `"${manifest.id}" is installed from a signed package; only a package signed by the same publisher can update it.`);
  if (existing && existing.trust !== trust) throw problem("ID_TAKEN", `"${manifest.id}" is already installed (${existing.trust}); a ${trust} package can't take over its id.`);
  await mkdir(path.join(root, "versions"), { recursive: true, mode: 0o700 });
  const state = existing || { id: manifest.id, versions: [] };
  const version = Math.max(0, ...state.versions.map(Number)) + 1;
  const staging = path.join(root, "versions", `${version}.installing`);
  if (await stat(path.join(staging, "package.json")).catch(() => null)) {
    throw problem("BROKEN", "Complete the interrupted package installation first.");
  }
  await rm(staging, { recursive: true, force: true });
  await cp(folder, staging, { recursive: true, filter: (src) => !/(^|\/)(node_modules|\.git)(\/|$)/u.test(src) });
  const installed = { ...manifest, trust, installedAt: new Date().toISOString(), version };
  await writeFile(path.join(staging, "app.json"), JSON.stringify(installed, null, 2), { mode: 0o600 });
  await rename(staging, path.join(root, "versions", String(version)));
  const data = appDataFolder(home, manifest.id);
  const dataExisted = Boolean(await stat(data).catch(() => null));
  await mkdir(data, { recursive: true, mode: 0o700 });
  const next = { id: manifest.id, name: manifest.name, kind: manifest.kind, trust, current: version, previous: state.current ?? null, previousGeneration: generationOf(state),
    versions: [...state.versions, version].slice(-KEEP_VERSIONS), grants: state.grants || [], updated: new Date().toISOString() };
  await writeJsonAtomic(path.join(root, "state.json"), next);
  const permissions = await registerPermissions(gate, { first: !existing, appId: manifest.id, name: manifest.name, trust, permissions: manifest.permissions });
  for (const old of state.versions.filter((v) => !next.versions.includes(v))) await rm(path.join(root, "versions", String(old)), { recursive: true, force: true });
  return { app: summary(installed), replaced: state.current ?? null, dataFolder: data, dataKept: dataExisted, ...(permissions ? { permissions } : {}) };
}
