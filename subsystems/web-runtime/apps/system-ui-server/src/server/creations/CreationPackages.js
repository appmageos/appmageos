// Packaging, side-loading, updates and the kill switch, for CreationService.
//
//   package   check + review (as deploy), then a reproducible signed .appmage (AppImage.js) in the
//             project's packages/ folder, signed with the person's publisher key (Wallet; made on
//             first use); with repo, also added to a diff-update repository (AppUpdates.js)
//   install   a .appmage someone gave the person: apps and web apps through AppPackages (pinning,
//             source permission, known-bad list, permissions); themes, widgets, applets and
//             experiences unpacked and installed through CreationService's own install
//   update    from a repository, fetching only the chunks the installed image lacks
//   disable   the kill switch: the app is turned off and unmounted, its data kept, the person told
import { execFile } from "node:child_process";
import { access, constants, lstat, mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { buildPackage, extractImage, sha256, signRotation, verifyPackage } from "./AppImage.js";
import { AppImageMounts } from "./AppImageMounts.js";
import { freeSpaceAt } from "../helpers/storage-space.js";
import { invalidate as invalidateInstalledApps } from "../app-runtime/InstalledApps.js";
import {
  allowSource, appsRoot, checkManifest, desktopContentPolicy, disablePackage, enablePackage, installedAppRoot, installPackageFile, listPackages, listSources,
  loadKnownBad, removeSource, rollbackPackage,
} from "./AppPackages.js";
import { publishToRepo, updateFromRepo } from "./AppUpdates.js";
import { readCreation, validContentId } from "./CreationChecks.js";
import { notifyDamagedApp } from "../desktop/DamagedAppNotice.js";
import { permissionGate } from "../permissions/PermissionGate.js";
import { keyringItems, PublisherKeys } from "./PublisherKeys.js";
import { kernelVerity } from "./FsVerity.js";
import { BaseClass, childEnvironment } from "../../../../user-session-server/src/runtime-kit/index.js";
import { complianceSummary } from "./AppCompliance.js";

const execFileAsync = promisify(execFile);
const FSCK_CANDIDATES = ["/usr/bin/fsck.erofs", "/usr/local/bin/fsck.erofs", "/usr/sbin/fsck.erofs"];
const VERSION = /^[0-9][0-9A-Za-z.+-]{0,63}$/u;
const problem = (code, error, extra = {}) => Object.assign(new Error(error), { code, ...extra });

async function findTool(candidates, name) {
  for (const file of candidates) if (await access(file, constants.X_OK).then(() => true, () => false)) return file;
  throw problem("EROFS_UNAVAILABLE", `${name} (erofs-utils) is not installed on this machine.`);
}

/** The most a theme, widget, applet or experience may unpack to. */
export const MAX_UNPACKED = 1024 * 1024 * 1024;

/** The signed file list as path -> { hash, size }, refused before anything is unpacked when it is malformed or too large. */
export function listedFiles(body, limit = MAX_UNPACKED) {
  const files = Array.isArray(body.files) ? body.files : [];
  if (!files.length || files.some((entry) => !Array.isArray(entry) || typeof entry[0] !== "string" || !Number.isSafeInteger(entry[2]) || entry[2] < 0)) throw problem("BAD_PACKAGE", "The signed file list is damaged.");
  if (files.reduce((sum, [, , size]) => sum + size, 0) > limit) throw problem("PACKAGE_TOO_LARGE", "The package unpacks to more than 1 GiB.");
  const listed = new Map(files.map(([rel, hash, size]) => [rel, { hash, size }]));
  if (listed.size !== files.length) throw problem("BAD_PACKAGE", "The signed file list contains duplicate paths.");
  return listed;
}

/** Bytes and entries under a folder being written. */
async function measure(dir) {
  const total = { bytes: 0, entries: 0 };
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    total.entries += 1;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) { const inner = await measure(full); total.bytes += inner.bytes; total.entries += inner.entries; }
    else total.bytes += (await lstat(full).catch(() => null))?.size || 0;
  }
  return total;
}

/** Unpack an image's files (unprivileged, no mount) and check each against the signed list. */
export async function unpackImage({ file, verified, into }) {
  const listed = listedFiles(verified.body);
  const bytes = [...listed.values()].reduce((sum, { size }) => sum + size, 0);
  const folders = new Set([...listed.keys()].flatMap((rel) => rel.split("/").slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join("/"))));
  // The image is written to the temporary folder first, its files then to theirs; the two may be one file system.
  const needed = bytes + verified.body.image.size;
  const [there, temporary] = await Promise.all([freeSpaceAt(path.dirname(into)), freeSpaceAt(os.tmpdir())]);
  if (needed > there.availableBytes || verified.body.image.size > temporary.availableBytes) throw problem("NO_SPACE", "There is not enough free space to unpack this package.");
  const work = await mkdtemp(path.join(os.tmpdir(), "appmage-unpack-"));
  // The image itself says how much comes out; more than the signed list names stops it.
  const stop = new AbortController();
  let watching = true;
  const watch = (async () => {
    while (watching) {
      const seen = await measure(into);
      if (seen.bytes > bytes || seen.entries > listed.size + folders.size) { stop.abort(); return; }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  })();
  try {
    const image = path.join(work, "image.erofs");
    await extractImage(file, verified.imageOffset, image, verified.body.image.sha256);
    await execFileAsync(await findTool(FSCK_CANDIDATES, "fsck.erofs"), [`--extract=${into}`, "--no-preserve", image], { env: childEnvironment(), timeout: 120000, signal: stop.signal });
  } catch (error) {
    if (stop.signal.aborted) throw problem("BAD_PACKAGE", "The image holds more than its signed file list.");
    throw error;
  } finally {
    watching = false;
    await watch;
    await rm(work, { recursive: true, force: true });
  }
  const seen = new Set();
  const walk = async (dir, rel) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(path.join(dir, entry.name), relPath);
      else {
        const expected = listed.get(relPath);
        const data = entry.isFile() && expected ? await readFile(path.join(dir, entry.name)) : null;
        if (!data || data.length !== expected.size || sha256(data) !== expected.hash) {
          throw problem("BAD_PACKAGE", `${relPath} in the image does not match the signed file list.`);
        }
        seen.add(relPath);
      }
    }
  };
  await walk(into, "");
  if (seen.size !== listed.size) throw problem("BAD_PACKAGE", "The image is missing files from its signed file list.");
}

export class CreationPackages extends BaseClass {
  /** @param {import("../services/CreationService.js").default} service */
  constructor(service) {
    super(service.appServer);
    this.service = service;
  }

  /** The session's permission gate (helper A): install/update/rollback/uninstall keep it in step. */
  gate() {
    return this.service.gate || permissionGate;
  }

  /** fs-verity on installed images (the kernel; tests hand in their own). */
  verity() {
    return this.service.verity || kernelVerity;
  }

  mounts() {
    return (this._mounts ||= this.service.mounts || new AppImageMounts(this.appServer));
  }

  dataHome() {
    return this.service.dataHome();
  }

  /** The publisher keys on this computer (Wallet; one per store publisher, PublisherKeys.js). */
  async publisherKeys() {
    const name = this.service.identity?.requireCurrentUser?.()?.username || "";
    const items = this.service.keyItems || keyringItems(await this.appServer.getService("KeyringService"));
    return new PublisherKeys({ items, name });
  }

  /** The computer's default signer (local packages and deploys). */
  async signer() {
    if (this.service.signer) return this.service.signer;
    return (await this.publisherKeys()).signer();
  }

  /**
   * The signer for a deploy of `id`: the key its last store publish here used (so the store's copy
   * can take over this build by provenance), else the key the installed copy is pinned to when it
   * is one of ours and not revoked, else the default. When the installed copy is pinned to another
   * of our keys, that key signs a rotation to the new one, so the deploy still updates it.
   */
  async deploySigner(id) {
    if (this.service.signer) return { signer: this.service.signer, rotation: null };
    const keys = await this.publisherKeys();
    const pinnedId = (await listPackages(this.dataHome()).catch(() => [])).find((a) => a.id === id)?.publisher || null;
    const pinned = pinnedId ? await keys.byKeyId(pinnedId) : null;
    const store = await this.appServer.getService("AppStoreService").catch(() => null);
    const publishedId = await store?.publishedKeyFor?.(id).catch(() => null);
    const published = publishedId ? await keys.byKeyId(publishedId) : null;
    const signer = (published && published.status !== "revoked" ? published : null)
      || (pinned && pinned.status !== "revoked" ? pinned : null) || await keys.signer();
    const rotation = pinned && pinned.keyId !== signer.keyId ? { oldKey: pinned.publicRaw, signature: signRotation({ id, newKey: signer.publicRaw }, pinned.privateKey) } : null;
    return { signer, rotation };
  }

  async policy({ acceptPermissions = [] } = {}) {
    const systemIds = new Set();
    const registry = await this.appServer.getService("DesktopAppRegistryService").catch(() => null);
    for (const app of registry?.apps || []) if (!app.userInstalled) systemIds.add(app.id);
    return { allowUnsigned: false, isSystemId: (id) => systemIds.has(id),
      knownBad: await loadKnownBad(this.dataHome()), acceptPermissions };
  }

  async refreshRegistry() {
    invalidateInstalledApps({ action: "changed" }); // Catalogue overlay, backend host
    await (await this.appServer.getService("DesktopAppRegistryService").catch(() => null))?.refresh?.();
  }

  // ── package ──
  /** `signer` (from AppStoreService.publish): the key of the store account publishing it; else the default. */
  async package({ project, version, repo, signer: given = null }) {
    const service = this.service;
    const { projectId, projectRoot, folder } = await service.creationFolder(project);
    await service.completeCreation?.(folder);
    const check = await service.check({ project: projectId });
    if (!check.ok) return { ok: false, code: "CHECK_FAILED", error: "The run check failed, so nothing was packaged.", errors: check.errors, steps: check.steps, project: projectId };
    const review = await service.review({ project: projectId, check });
    if (review.ran && review.verdict === "fix") return { ok: false, code: "REVIEW_FINDINGS", error: review.error, findings: review.findings, project: projectId };
    const { creation } = await readCreation(folder);
    let manifest = creation;
    let kind = creation.kind;
    if (creation.kind === "app") {
      manifest = JSON.parse(await readFile(path.join(folder, "app.json"), "utf8"));
      kind = manifest.kind;
    }
    const out = path.join(projectRoot, "packages");
    const chosen = version || manifest.version || creation.version || await this.nextVersion(out, creation.id);
    if (!VERSION.test(String(chosen))) return { ok: false, code: "INVALID_COMMAND_INPUT", error: "version: like 1.0.0." };
    const signer = given || await this.signer();
    const built = await buildPackage({ folder, out, id: creation.id, kind, name: creation.name || manifest.name, version: String(chosen), manifest, signer });
    const published = repo ? await publishToRepo({ file: built.file, repo }) : null;
    return { ok: true, verified: true, project: projectId, ...built, version: String(chosen), keyCreated: Boolean(signer.created),
      review: review.ran ? { verdict: review.verdict } : { ran: false, reason: review.reason },
      // The compliance score (a target, never a gate): the store listing carries this summary.
      ...(check.compliance ? { compliance: complianceSummary(check.compliance) } : {}),
      ...(published ? { repo: published } : {}),
      next: `Install it elsewhere with create install {"file":"${built.file}"}${published ? `; installed copies update with create update {"appId":"${creation.id}","repo":"${published.repo}"}` : ""}.` };
  }

  async nextVersion(out, id) {
    const names = await readdir(out).catch(() => []);
    const prefix = `${id}-1.0.`;
    const used = names.filter((n) => n.startsWith(prefix) && n.endsWith(".appmage")).map((n) => Number(n.slice(prefix.length, -".appmage".length))).filter(Number.isInteger);
    return `1.0.${used.length ? Math.max(...used) + 1 : 0}`;
  }

  /** Deploy of an app creation: package it (signed when the keyring is open) and install it as local. */
  async deployApp(creation, dir) {
    const work = await mkdtemp(path.join(os.tmpdir(), "appmage-deploy-"));
    try {
      const manifest = JSON.parse(await readFile(path.join(dir, "app.json"), "utf8"));
      let signer = null, rotation = null;
      try { ({ signer, rotation } = await this.deploySigner(creation.id)); } catch (error) { this.log.warn("Deploying unsigned: no publisher key", { code: error.code }); }
      const built = await buildPackage({ folder: dir, out: work, id: creation.id, kind: manifest.kind, name: manifest.name, version: manifest.version || "0.0.0-local", manifest, signer,
        ...(rotation ? { rotation } : {}) });
      const policy = { ...(await this.policy({ acceptPermissions: manifest.permissions || [] })), allowUnsigned: true };
      return await installPackageFile({ home: this.dataHome(), file: built.file, trust: "local", policy, mounts: this.mounts(), gate: this.gate(), verity: this.verity() });
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }

  // ── install a file ──
  resolveFile(file) {
    const home = this.service.home();
    const full = path.resolve(home, String(file).replace(/^~(?=\/|$)/u, home));
    if (full !== home && !full.startsWith(`${home}${path.sep}`) && !full.startsWith(`${this.dataHome()}${path.sep}`)) {
      throw problem("OUTSIDE_HOME", "The package must be in your home folder.");
    }
    return full;
  }

  /** `allowUnsigned`: only from installUnsigned, the person's own choice. */
  async install({ file, acceptPermissions = [] }, { allowUnsigned = false } = {}) {
    const full = allowUnsigned ? file : this.resolveFile(file);
    const verified = await verifyPackage(full);
    const { body } = verified;
    const policy = { ...(await this.policy({ acceptPermissions })), allowUnsigned };
    if (["app", "web"].includes(body.kind)) {
      const result = await installPackageFile({ home: this.dataHome(), file: full, verified, trust: "side-loaded", policy, mounts: this.mounts(), gate: this.gate(), verity: this.verity() });
      await this.refreshRegistry();
      return { ok: true, verified: true, kind: body.kind, ...result,
        next: body.kind === "web" ? `Open it: DesktopAppRegistryRpc.launchApp {"appId":"${body.id}"}.` : `Installed; it starts when the app runtime launches it (installedAppRoot).` };
    }
    return this.installExtension({ file: full, verified, policy });
  }

  /**
   * The person chose, past a warning, to install something nobody signed: a .appmage file or an app
   * folder. A folder becomes a package first, so it goes through everything a file does.
   */
  async installUnsigned({ path: chosen, acceptPermissions = [] }) {
    const full = this.resolveFile(chosen);
    const info = await lstat(full).catch(() => null);
    if (!info) throw problem("NOT_FOUND", "There is nothing at that place.");
    if (!info.isDirectory()) return this.install({ file: full, acceptPermissions }, { allowUnsigned: true });
    let manifest;
    try { manifest = JSON.parse(await readFile(path.join(full, "app.json"), "utf8")); } catch (error) {
      throw problem("INVALID_PACKAGE", error.code === "ENOENT" ? "This folder is not an app: it has no app.json." : `app.json is not valid JSON: ${error.message}`);
    }
    const { errors } = checkManifest(manifest);
    if (errors.length) throw problem("INVALID_PACKAGE", `The app is not valid: ${errors.join(" ")}`, { errors });
    const work = await mkdtemp(path.join(os.tmpdir(), "appmage-folder-"));
    try {
      const version = VERSION.test(String(manifest.version || "")) ? String(manifest.version) : "0.0.0";
      const built = await buildPackage({ folder: full, out: work, id: manifest.id, kind: manifest.kind, name: manifest.name, version, manifest });
      return await this.install({ file: built.file, acceptPermissions }, { allowUnsigned: true });
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }

  /**
   * A theme, widget, applet or experience package: same checks, then the kind's own install.
   * trust "store" (from the AppMageOS store, key-checked by the caller) skips the
   * side-load source permission; everything else is the same.
   */
  async installExtension({ file, verified, trust = "side-loaded", publicStore = false, policy = null }) {
    const { body } = verified;
    const state = await this.service.readState(body.kind, body.id);
    const installedState = state ? { trust: state.trust || "local", publisher: state.publisher || null, packageVersion: state.packageVersion && await this.service.contentInstalled(body.kind, body.id) ? state.packageVersion : null } : null;
    const publisher = await desktopContentPolicy({ home: this.dataHome(), trust, policy: policy || await this.policy() }, verified, installedState);
    if (!validContentId(body.kind, body.id) || body.manifest?.id !== body.id || body.manifest.kind !== body.kind) {
      throw problem("BAD_PACKAGE", "The desktop content must have a valid ID and match the signed package ID and kind.");
    }
    const creation = { ...body.manifest, kind: body.kind, id: body.id, name: body.name };
    const work = await mkdtemp(path.join(os.tmpdir(), "appmage-ext-"));
    try {
      const into = path.join(work, "files");
      await unpackImage({ file, verified, into });
      const publicPackage = publicStore && trust === "store" && verified.signed ? { body, signature: verified.signature } : null;
      const installed = await this.service.install(creation, into, { publicPackage });
      if (!installed.verified) throw problem("NOT_VERIFIED", "The installed desktop content could not be verified.");
      const dir = this.service.stateDir(body.kind, body.id);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const next = { ...(state || { kind: body.kind, id: body.id, versions: [], current: null, previous: null }),
        trust, publisher, packageVersion: body.version, imageSha256: body.image.sha256, installedFrom: "package", updatedAt: new Date().toISOString() };
      await this.service.writeState(body.kind, body.id, next);
      return { ok: true, verified: Boolean(installed.verified), kind: body.kind, id: body.id, version: body.version, publisher: publisher?.keyId || null, ...installed };
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }

  // ── sources, updates, kill switch ──
  async allowSource({ source, name }) {
    return { ok: true, verified: true, ...(await allowSource(this.dataHome(), { source, name })) };
  }

  async removeSource({ source }) {
    return { ok: true, verified: true, ...(await removeSource(this.dataHome(), source)) };
  }

  async sources() {
    return { ok: true, sources: await listSources(this.dataHome()) };
  }

  async update({ appId, repo, reader, expectKey, storeEntry, version, report, acceptPermissions = [] }) {
    const state = JSON.parse(await readFile(path.join(appsRoot(this.dataHome()), appId, "state.json"), "utf8").catch(() => "null"));
    if (!state) throw problem("NOT_FOUND", `No installed app "${appId}".`);
    if (state.disabled) throw problem("APP_DISABLED", `"${state.name || appId}" is turned off; it is not updated.`);
    const result = await updateFromRepo({ home: this.dataHome(), id: appId, repo, ...(reader ? { reader } : {}), expectKey, storeEntry, version, report, trust: state.trust,
      policy: await this.policy({ acceptPermissions }), mounts: this.mounts(), gate: this.gate(), verity: this.verity() });
    if (result.updated) await this.refreshRegistry();
    return { ok: true, verified: true, ...result };
  }

  async rollbackApp({ appId }) {
    const result = await rollbackPackage({ home: this.dataHome(), id: appId, mounts: this.mounts(), gate: this.gate(), verity: this.verity() });
    await this.refreshRegistry();
    return { ok: true, verified: true, ...result };
  }

  async disable({ appId, reason, by = "person" }) {
    const result = await disablePackage({ home: this.dataHome(), id: appId, reason, by, mounts: this.mounts() });
    await this.refreshRegistry();
    await this.notifyDisabled(result);
    return { ok: true, verified: true, ...result };
  }

  async enable({ appId }) {
    const result = await enablePackage({ home: this.dataHome(), id: appId });
    await this.refreshRegistry();
    return { ok: true, verified: true, ...result };
  }

  async notifyDisabled({ id, name, disabled }) {
    const notifications = await this.appServer.getService("OSNotificationService").catch(() => null);
    await notifications?.addNotification?.({ title: `${name || id} was turned off`,
      text: `${disabled.reason || "It was turned off."} Its data is kept; you can uninstall it or turn it back on in Settings › Apps.`, appName: "Apps", icon: "shield-exclamation" }).catch(() => {});
  }

  /** Hand-off for the gateway and backend host: where this app's files are (mounting as needed). */
  async installedAppRoot(id) {
    try {
      return await installedAppRoot({ home: this.dataHome(), id, mounts: this.mounts(), knownBad: await loadKnownBad(this.dataHome()),
        onKilled: async (result) => { await this.refreshRegistry(); await this.notifyDisabled(result); } });
    } catch (error) {
      if (error.code === "APP_DAMAGED") await notifyDamagedApp({ appServer: this.appServer, home: this.dataHome(), id });
      throw error;
    }
  }

  /** The caller stopped using the app's files: unmounted once idle. */
  releaseAppRoot({ id, version }) {
    this.mounts().release({ id, slot: version });
  }
}

