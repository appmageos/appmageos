import { BaseService, childEnvironment } from "../../../../user-session-server/src/runtime-kit/index.js";
import { IncusProvider } from "./machines/providers/IncusProvider.js";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { readFile, writeFile, rename, mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { ensureIsolatedNetwork, networkIsolation, bindInstance, assertAdmission, cutInstance, hostAddressesFrom, IsolationError } from "./machines/network-isolation.js";
import { TrialGuests, MADE_KEY } from "./machines/trial-guests.js";
import { ContainerDesktops } from "./machines/container-desktops.js";
import { isOwnContainerImage, isRecordedImage } from "./machines/own-images.js";
import { withNetworkFileLock, NETWORK_LOCK_DIR } from "./machines/network-lock.js";

// A host whose isolated guest failed its post-start check is not ready for trials until an operator
// resolves it (machines.network.resolve): persisted in the agent's own state directory.
export const QUARANTINE_PATH = "/var/lib/appmage/machine-agent/network-quarantine.json";

// The machine agent is a trusted service in incus-admin (root-equivalent on this host). It runs only
// these operations, each logged with its target (job.audit); anything else is refused before any
// work (cloud-try-compute-pool.md §9.4, privilege note).
export const JOB_OPERATIONS = Object.freeze([
  "machines.instance.create", "machines.instance.start", "machines.instance.stop", "machines.instance.restart",
  "machines.network.ensure", "machines.network.status", "machines.network.resolve", "machines.instance.config", "machines.instance.destroy",
  "machines.instance.status", "machines.image.list", "machines.image.pull", "machines.instance.list",
  "stream.start", "stream.stop", "system.info", "system.users.list", "system.oscfg.exec", "system.console.status",
  "system.console.switch-user", "system.console.logout", "system.console.lock", "system.power.reboot", "system.power.shutdown",
]);
/** What reaches into a virtual machine from outside: only with this computer's own yes (DeviceDesktopGate.job). */
export const MACHINE_JOBS = Object.freeze(["create", "start", "stop", "restart", "config", "destroy"].map((step) => `machines.instance.${step}`));
/** Root1's refusals of a restart, shutdown or log out, by the name of its error: whoever asked is told these words. */
const ROOT_REFUSALS = Object.freeze({
  UnsavedWork: ["UNSAVED_WORK", "Somebody at this computer has unsaved work."],
  UpdateRunning: ["UPDATE_RUNNING", "An update is being installed on this computer."],
  ShutdownHeld: ["SHUTDOWN_HELD", "A program on this computer has to finish first."],
});
/** An image's name goes into file names and commands: letters, digits, dots, dashes and underscores, and no path or option. */
const IMAGE_NAME = /^[a-z0-9][a-z0-9._-]{0,127}$/iu;
/** What an image was made from, as properties of the image in Incus: its name can stay while its content changes. */
const DISK_KEY = "appmage.sha256", METADATA_KEY = "appmage.metadata-sha256";
// On a container image that this service imported itself, with its release: what it may remove again. It proves nothing else.
const OWN_IMPORT_KEY = "appmage.own-container";
const assertImageName = (name) => {
  if (!IMAGE_NAME.test(name)) throw Object.assign(new Error("That is not a name for an image."), { code: "IMAGE_NAME_INVALID" });
};
const AUDITED = /^(machines\.(instance\.(create|start|stop|restart|config|destroy)|network\.(ensure|resolve)|image\.pull)|system\.(power|console|oscfg))/u;

/**
 * CommandExecutionService
 *
 * Generic, typed remote job execution service on AppMageOS host nodes.
 * Dispatched via AgentConnectionService over the secure agent WebSocket.
 *
 * Strictly typed operations:
 * - machines.instance.create
 * - machines.instance.start
 * - machines.instance.stop
 * - machines.instance.restart
 * - machines.instance.destroy
 * - machines.instance.status
 * - machines.instance.list
 * - machines.image.list
 * - machines.image.pull
 * - stream.start
 * - stream.stop
 * - system.info
 *
 * No arbitrary shell execution permitted.
 */
export default class CommandExecutionService extends BaseService {
  constructor(appServer, config = {}) {
    super(appServer, config);
    this.name = "CommandExecutionService";
    this.incus = config.incusProvider || new IncusProvider(config.incusOptions || {});
    /** What this agent made for trials itself; DeviceDesktopGate asks it when nobody is there to be asked. */
    this.trialGuests = new TrialGuests({ incus: this.incus, ...(config.trialGuests || {}) });
    this.containerDesktops = new ContainerDesktops({ incus: this.incus, trialGuests: this.trialGuests, ownImages: () => this.ownImages, ...(config.containerDesktops || {}) });
  }

  async initialize() {
    await super.initialize();
    this.log.info("CommandExecutionService: ready");
  }

  async _getRemoteRootClient() {
    if (this.remoteRootClient) return this.remoteRootClient;
    if (this.config.remoteRootClient) {
      this.remoteRootClient = this.config.remoteRootClient;
      return this.remoteRootClient;
    }
    const RemoteRootClient = (await import("./remote-session/RemoteRootClient.js")).default;
    this.remoteRootClient = new RemoteRootClient({ fakeRoot: this.config.fakeRoot });
    return this.remoteRootClient;
  }

  /**
   * One of the console and power actions, done by root. A call that failed is a failed job, never
   * an "ok": whoever asked would believe the computer restarted or locked. The reason goes to our log.
   */
  async _rootAction(operation, method, words, message) {
    let problem = null;
    try {
      const result = await (await this._getRemoteRootClient())[method]();
      if (result?.ok === false) problem = result.error || result.message || "refused";
    } catch (err) {
      const refusal = ROOT_REFUSALS[String(err?.type || "").replace(/^org\.appmage\.Root1\.Error\./u, "")];
      if (refusal) {
        this.log.info(`${operation} refused`, { reason: refusal[0] });
        throw Object.assign(new Error(refusal[1]), { code: refusal[0] });
      }
      problem = err.message || String(err);
    }
    if (problem) {
      this.log.error(`${operation} failed`, { error: problem });
      throw Object.assign(new Error(`This computer could not ${words}.`), { code: "ROOT_CALL_FAILED" });
    }
    return { ok: true, message };
  }

  async _findOsCfgPath() {
    const { access, constants } = await import("node:fs/promises");
    for (const p of ["/usr/bin/os-cfg", "/usr/local/bin/os-cfg"]) {
      try {
        await access(p, constants.X_OK);
        return p;
      } catch {}
    }
    return null;
  }

  async _runOsCfg(args = [], env = {}) {
    const binary = await this._findOsCfgPath();
    if (!binary) {
      throw new Error("os-cfg CLI is not installed on this system");
    }
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const execFileAsync = promisify(execFile);
    const { stdout } = await execFileAsync(binary, args, {
      timeout: 20_000,
      encoding: "utf8",
      env: childEnvironment(env)
    });
    return stdout.trim();
  }

  async _runOsCfgJson(args = [], env = {}) {
    const out = await this._runOsCfg([...args, "--json"], env);
    try {
      return JSON.parse(out);
    } catch {
      return null;
    }
  }

  /**
   * Resolve (creating if absent) the Machines environment + workload named in
   * the create payload, then register the instance as a component in that
   * workload -- which both provisions the VM and makes it visible in the
   * Machines "Trials" workload view. Returns the created component, or null if
   * the Machines RPC surface is unreachable (headless host with no session).
   */
  async _ensureMachinesComponent(payload, uid) {
    const envName = payload.environmentName || "Default";
    const workloadName = payload.workloadName || envName;
    // "user" scope: the Machines metadata store lives in the owner's runtime
    // dir (writable), matches how existing trial components are recorded.
    // "device" scope needs /var/lib/appmage/machines/device which the user
    // runtime cannot create.
    const scope = payload.scope || "user";
    const cfgEnv = { APPMAGE_UID: String(uid) };

    const envList = await this._runOsCfgJson(["machines", "env", "list", "--scope", scope], cfgEnv);
    if (!Array.isArray(envList)) return null; // RPC surface not available
    let environment = envList.find(e => e.name === envName);
    if (!environment) {
      environment = await this._runOsCfgJson(
        ["machines", "env", "create", envName, "--scope", scope],
        cfgEnv
      );
    }
    const environmentId = environment?.id;
    if (!environmentId) return null;

    const wlList = await this._runOsCfgJson(
      ["machines", "wl", "list", environmentId, "--scope", scope],
      cfgEnv
    );
    let workload = Array.isArray(wlList) ? wlList.find(w => w.name === workloadName) : null;
    if (!workload) {
      workload = await this._runOsCfgJson(
        ["machines", "wl", "create", environmentId, workloadName, "--scope", scope],
        cfgEnv
      );
    }
    const workloadId = workload?.id;
    if (!workloadId) return null;

    const runtimeType = payload.runtimeType || "incus-vm";
    const image = payload.source?.alias || payload.source?.reference || "appmageos-dev";
    const hw = payload.hardware || {};
    const args = [
      "machines", "component", "create",
      environmentId, workloadId, payload.name, runtimeType, image,
      "--scope", scope,
      // The engine instance MUST keep the caller's name -- streamd and the
      // trial lifecycle address the VM by it (/run/incus/<name>/qemu.spice).
      "--runtime-name", payload.name
    ];
    if (payload.ephemeral) args.push("--ephemeral");
    if (hw.memory?.sizeString) args.push("--memory", hw.memory.sizeString);
    if (hw.cpu?.cores) args.push("--cores", String(hw.cpu.cores));
    if (hw.disk?.sizeString) args.push("--disk", hw.disk.sizeString);
    if (hw.gpu?.type) args.push("--gpu", hw.gpu.type);
    if (payload.ownerUser) args.push("--owner", payload.ownerUser);

    const component = await this._runOsCfgJson(args, cfgEnv);
    if (!component?.id) return null;

    // ComponentManager provisions the engine instance asynchronously. The
    // trial flow starts the VM in a separate job right after this returns, so
    // block here until the Incus instance actually exists.
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
      try {
        const inst = await this.incus.getInstance(payload.name);
        if (inst && !inst.error) return component;
      } catch { /* not ready yet */ }
      await new Promise(r => setTimeout(r, 2000));
    }
    throw new Error(`component ${component.id} created but Incus instance '${payload.name}' did not appear within 90s`);
  }

  /**
   * The UID of a host user. With `required`, an unknown user is an error instead of the 1000
   * fallback: a caller that names a dedicated owner (for example the trial user) must never get
   * a machine owned by the desktop's own login (cloud-try-compute-pool.md G7).
   */
  async _resolveUserUid(username, { required = false } = {}) {
    if (!username) {
      if (required) throw new Error("A host user is required");
      return 1000;
    }
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const execFileAsync = promisify(execFile);
    try {
      const { stdout } = await execFileAsync("id", ["-u", String(username).trim()], { timeout: 3000, encoding: "utf8" });
      const parsed = parseInt(stdout.trim(), 10);
      if (Number.isInteger(parsed)) return parsed;
    } catch {
      // fall through
    }
    if (required) throw new Error(`Host user '${String(username).trim()}' does not exist on this machine`);
    return 1000;
  }

  /**
   * The UID a machine job acts as. A job that names its owner (`ownerUser`, e.g. the trial user)
   * resolves it strictly on every call -- create, start, stop, restart, destroy, config -- and never
   * falls back to the desktop's own login; older jobs without one keep the legacy resolution.
   */
  _hostAddresses() { return hostAddressesFrom(os.networkInterfaces()); }

  async _readQuarantine() {
    try { const v = JSON.parse(await readFile(this.quarantinePath || QUARANTINE_PATH, "utf8")); return Array.isArray(v) ? v : []; }
    catch (err) { if (err?.code === "ENOENT") return []; throw err; }
  }

  async _writeQuarantine(entries) {
    const path = this.quarantinePath || QUARANTINE_PATH;
    await mkdir(path.slice(0, path.lastIndexOf("/")), { recursive: true, mode: 0o700 });
    await writeFile(`${path}.tmp`, JSON.stringify(entries), { mode: 0o600 });
    await rename(`${path}.tmp`, path);
  }

  async _quarantine(entry) {
    const entries = await this._readQuarantine();
    entries.push({ ...entry, at: new Date().toISOString() });
    await this._writeQuarantine(entries);
  }

  async _refuseQuarantined() {
    const entries = await this._readQuarantine();
    if (entries.length) throw new IsolationError(`This host is quarantined after an isolation breach (${entries.map((q) => q.instance).join(", ")}); an operator must resolve it.`, "HOST_QUARANTINED");
  }

  /**
   * One reconcile or bind-and-start at a time per network: within this process (a promise chain)
   * and across processes (the kernel lock Root1's helper also takes), so drift repair or an
   * administrator's isolate never runs between a check and a start.
   */
  async _withNetworkLock(network, fn) {
    this._networkLocks ||= new Map();
    const key = String(network || "");
    const prev = this._networkLocks.get(key) || Promise.resolve();
    let release;
    const mine = new Promise((r) => { release = r; });
    const chain = prev.then(() => mine);
    this._networkLocks.set(key, chain);
    await prev.catch(() => {});
    try { return await withNetworkFileLock(network, fn, { dir: this.networkLockDir || NETWORK_LOCK_DIR }); } finally {
      release();
      if (this._networkLocks.get(key) === chain) this._networkLocks.delete(key);
    }
  }

  /** Everyone with an account here, homed or classic: [{username, uid}]. Throws when that can't be read. */
  async accounts() { return (await this._listSystemUsers({ everyone: true })).map(({ username, uid }) => ({ username, uid })); }

  /**
   * The engine's names of one person's machines; throws when their list can't be read. The screen and the jobs act on
   * the engine's name, and the name a machine is shown by can be another person's engine name.
   */
  async machinesOf(uid) {
    const list = await this._runOsCfgJson(["machines", "component", "list"], { APPMAGE_UID: String(uid) });
    if (!Array.isArray(list)) throw new Error("The list of machines could not be read");
    return list.map((machine) => machine.runtimeName || machine.name);
  }

  /** In whose account a job would create a machine: a name, or null when that is nobody's (a service account). */
  async accountOf(payload) {
    const uid = await this._jobUid(payload);
    return (await this.accounts()).find((account) => account.uid === uid)?.username || null;
  }

  async _jobUid(payload) {
    if (payload.ownerUser) return this._resolveUserUid(payload.ownerUser, { required: true });
    return payload.username ? this._resolveUserUid(payload.username) : process.getuid(); // our own, never the desktop's
  }

  /**
   * A new private folder for one image download. Its name can't be known before, so nobody can prepare
   * the folder or its files, and what is imported is what was downloaded.
   */
  async _newImageFolder(places = this.imagePlaces || ["/var/lib/appmage/machine-agent/images", "/var/lib/appmage/images"]) {
    for (const place of places) {
      try {
        await mkdir(place, { recursive: true });
        for (const name of await readdir(place)) { // left by a download that was killed
          const old = name.startsWith("download-") && await stat(path.join(place, name)).catch(() => null);
          if (old && Date.now() - old.mtimeMs > 86_400_000) await rm(path.join(place, name), { recursive: true, force: true }).catch(() => {});
        }
        return await mkdtemp(path.join(place, "download-"));
      } catch { /* not ours to write */ }
    }
    return mkdtemp(path.join(os.tmpdir(), "appmage-image-"));
  }

  /** One file of an image to `destPath`. `httpsOnly`: also where the address leads to another one. */
  async _downloadFile(url, destPath, { httpsOnly = false } = {}) {
    this.log.info(`Downloading ${url} -> ${destPath}...`);
    // Try curl first for robust streaming and low memory footprint
    try {
      await promisify(execFile)("curl", [
        "-f", "-L",
        ...(httpsOnly ? ["--proto", "=https", "--proto-redir", "=https"] : []),
        "--retry", "3",
        "--retry-delay", "2",
        "-s", "-S",
        "-o", destPath,
        "--url", url
      ], { env: childEnvironment(), timeout: 600_000 });
      this.log.info(`Downloaded ${destPath} via curl.`);
      return;
    } catch (curlErr) {
      if (httpsOnly) throw new Error(`Failed to download ${url}: ${curlErr.message}`);
      this.log.warn(`curl download failed (${curlErr.message}), falling back to fetch stream...`);
    }

    const resp = await fetch(url);
    if (!resp.ok) throw new Error(`Failed to download ${url}: HTTP ${resp.status} ${resp.statusText}`);
    if (!resp.body) throw new Error(`Empty response body from ${url}`);
    await pipeline(Readable.fromWeb(resp.body), createWriteStream(destPath));
    this.log.info(`Downloaded ${destPath} via fetch stream.`);
  }

  /**
   * The image `reference` is in Incus. A given fingerprint, or digests, say which one: another one under the same name doesn't count, the right
   * one is fetched and takes the name. Resolves with its `fingerprint`, which a machine is made from.
   */
  async _ensureAppMageOsImage(reference = "appmageos-dev", options = {}) {
    // A second request for the same image waits for the first one's download.
    const key = JSON.stringify([reference, options.sha256 || null, options.metadataSha256 || null, options.fingerprint || null, options.url || null, options.metadataUrl || null]);
    this.imageFetches ||= new Map();
    if (!this.imageFetches.has(key)) this.imageFetches.set(key, this._fetchAppMageOsImage(reference, options).finally(() => this.imageFetches.delete(key)));
    return await this.imageFetches.get(key);
  }

  async _fetchAppMageOsImage(reference, options) {
    const rawRef = String(reference || "appmageos-dev");
    const cleanRef = rawRef.replace(/^images:/, "").trim();
    assertImageName(cleanRef);
    const isDev = cleanRef.includes("dev");

    const digest = (field) => {
      const value = options[field] ? String(options[field]).toLowerCase().replace(/^sha256:/, "") : null;
      if (value && !/^[a-f0-9]{64}$/.test(value)) throw new Error(`${field} must be a hex digest`);
      return value;
    };
    const wantDisk = digest("sha256"), wantMetadata = digest("metadataSha256"), wantFingerprint = digest("fingerprint");
    const trialHost = (await this.trialGuests.trialUser()) !== null;
    const notVerifiable = () => Object.assign(new Error("A host for trials takes an image only over https and with its fingerprint and the digests of its disk and its metadata."), { code: "IMAGE_NOT_VERIFIABLE" });
    if (trialHost && !(wantDisk && wantMetadata && wantFingerprint)) throw notVerifiable();

    // 1. Check if the image is already in the Incus store: the one with this fingerprint, which Incus computed from its
    // content; or with these digests, which an image can also claim in its own metadata; or without any the one with this name.
    const verified = Boolean(wantFingerprint || wantDisk || wantMetadata);
    try {
      const image = (await this.incus._request("GET", "/1.0/images?recursion=1") || []).find((img) => (wantFingerprint ? img.fingerprint === wantFingerprint : verified
        ? (!wantDisk || img.properties?.[DISK_KEY] === wantDisk) && (!wantMetadata || img.properties?.[METADATA_KEY] === wantMetadata)
        : (img.aliases || []).some((a) => a.name === cleanRef || a.name === rawRef) || img.fingerprint === cleanRef));
      if (image) {
        if (verified) await this._nameImage(cleanRef, image.fingerprint);
        this.log.info(`Incus image '${cleanRef}' is already available in local image store.`);
        return { ok: true, reference: cleanRef, status: "already_present", fingerprint: image.fingerprint };
      }
    } catch (checkErr) {
      this.log.debug(`Failed to pre-check existing Incus images: ${checkErr.message}`);
    }

    // 2. Resolve the portal URL. OSSupernet.getPortalUrl() is the one place
    // this ever gets resolved (Root1 machine-wide, falling back to the
    // build-time default itself) -- no second default here.
    const supernet = await this.appServer.getService("OSSupernet");
    let portalUrl = (await supernet.getPortalUrl()).replace(/\/+$/, "");

    // 3. Determine target artifact URLs based on reference & fallback
    const targetProfile = isDev ? "dev" : "release";
    const qcow2Name = isDev ? "appmageos-dev.qcow2" : "appmageos.qcow2";

    let metadataUrl = `${portalUrl}/artifacts/images/${targetProfile}/metadata.tar.xz`;
    let qcow2Url = `${portalUrl}/artifacts/images/${targetProfile}/${qcow2Name}`;
    // An explicit image (both files) from the caller, e.g. a versioned release for trial hosts.
    const explicitSource = Boolean(options.url && options.metadataUrl);
    if (explicitSource) {
      qcow2Url = String(options.url);
      metadataUrl = String(options.metadataUrl);
    }
    // On a host for trials nothing is fetched that can't be checked: both files over https, each with its digest.
    if (trialHost && !(explicitSource && [qcow2Url, metadataUrl].every((url) => URL.canParse(url) && new URL(url).protocol === "https:"))) throw notVerifiable();

    this.log.info(`Ensuring Incus image '${cleanRef}' from OSPortal (${portalUrl})...`);

    // Verify reachability of metadataUrl; fallback from release -> dev if release not found (e.g. in dev portal)
    try {
      const headCheck = explicitSource ? { ok: true } : await fetch(metadataUrl, { method: "HEAD" });
      if (!headCheck.ok && targetProfile === "release") {
        this.log.warn(`Release image metadata at ${metadataUrl} returned ${headCheck.status}. Checking dev profile fallback...`);
        const devMeta = `${portalUrl}/artifacts/images/dev/metadata.tar.xz`;
        const devCheck = await fetch(devMeta, { method: "HEAD" });
        if (devCheck.ok) {
          this.log.info("Found fallback dev image bundle on OSPortal.");
          metadataUrl = devMeta;
          qcow2Url = `${portalUrl}/artifacts/images/dev/appmageos-dev.qcow2`;
        }
      }
    } catch (headErr) {
      this.log.debug(`HEAD check failed on ${metadataUrl}: ${headErr.message}`);
    }

    // 4. Download into writable temp/cache directory
    const workDir = await this._newImageFolder();
    try {
      const tmpMetadata = path.join(workDir, `metadata-${cleanRef}.tar.xz`);
      const tmpQcow2 = path.join(workDir, `disk-${cleanRef}.qcow2`);

      // Download metadata & qcow2
      await this._downloadFile(metadataUrl, tmpMetadata, { httpsOnly: trialHost });
      await this._downloadFile(qcow2Url, tmpQcow2, { httpsOnly: trialHost });

      // The digests from the caller are checked before anything is imported. Incus names an image by the digest of both files together.
      const both = createHash("sha256"), digests = [];
      for (const [file, want] of [[tmpMetadata, wantMetadata], [tmpQcow2, wantDisk]]) {
        const hash = createHash("sha256");
        for await (const chunk of createReadStream(file)) { hash.update(chunk); both.update(chunk); }
        const got = hash.digest("hex");
        digests.push(got);
        if (want && got !== want) throw new Error(`Image digest mismatch for '${cleanRef}': expected ${want}, got ${got}`);
        if (want) this.log.info(`Image digest verified for '${path.basename(file)}'`);
      }

      // 5. Import into Incus
      const fingerprint = both.digest("hex");
      if (wantFingerprint && fingerprint !== wantFingerprint) throw new Error(`Image fingerprint mismatch for '${cleanRef}': expected ${wantFingerprint}, got ${fingerprint}`);
      await this._placeImage({ metadata: tmpMetadata, image: tmpQcow2, fingerprint, alias: cleanRef, properties: { [METADATA_KEY]: digests[0], [DISK_KEY]: digests[1] } });
      return { ok: true, reference: cleanRef, status: "pulled", fingerprint };
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => {}); // whatever happened, the disk is not left full
    }

  }

  /** Two checked files, `metadata` and `image`, become the image `fingerprint` in Incus, with `properties`, and `alias` stands for it. */
  async _placeImage({ metadata, image, fingerprint, alias, properties = {} }) {
    const known = await this.incus._request("GET", `/1.0/images/${fingerprint}`).catch((error) => { if (error.notFound) return null; throw error; });
    if (!known) {
      this.log.info(`Importing downloaded image into Incus for '${alias}'...`);
      let said;
      try {
        said = await this._runIncus(["image", "import", metadata, image]);
      } catch (importErr) {
        this.log.error(`incus image import failed: ${importErr.message}`);
        throw new Error(`Failed to import Incus image '${alias}': ${importErr.message}`);
      }
      const made = /\b[0-9a-f]{64}\b/u.exec(said)?.[0];
      if (made && made !== fingerprint) {
        await this.incus._request("DELETE", `/1.0/images/${made}`).catch((error) => this.log.warn(`An image that is not the expected one was not removed: ${error.message}`));
        throw new Error(`Failed to import Incus image '${alias}': it became ${made}, not ${fingerprint}`);
      }
    }
    await this.incus._request("PATCH", `/1.0/images/${fingerprint}`, { properties });
    await this._nameImage(alias, fingerprint);
  }

  /** What the command said. */
  async _runIncus(args) {
    const { stdout } = await promisify(execFile)("incus", args, { timeout: 600_000, env: childEnvironment({ PATH: `/usr/bin:/usr/local/bin:${process.env.PATH || ""}`, LC_ALL: "C" }) });
    return stdout;
  }

  /**
   * `name` stands for the image `fingerprint` from now on. The one it stood for is removed when it was fetched here by its
   * digests (DISK_KEY) and has no other name; any other image stays. Machines that were made from it have their own disk and go on.
   */
  async _nameImage(name, fingerprint) {
    const at = `/1.0/images/aliases/${encodeURIComponent(name)}`;
    const old = await this.incus._request("GET", at).catch((error) => { if (error.notFound) return null; throw error; });
    if (old?.target === fingerprint) return;
    if (!old) { await this.incus._request("POST", "/1.0/images/aliases", { name, target: fingerprint }); return; }
    await this.incus._request("PUT", at, { target: fingerprint, description: old.description || "" });
    this.log.info(`Incus image '${name}' is another one now: ${old.target.slice(0, 12)} -> ${fingerprint.slice(0, 12)}`);
    try {
      const image = await this.incus._request("GET", `/1.0/images/${old.target}`);
      if (image?.properties?.[DISK_KEY] && !image.aliases?.length) await this.incus._request("DELETE", `/1.0/images/${old.target}`);
    } catch (error) { this.log.warn(`The earlier image of '${name}' was not removed: ${error.message}`); }
  }

  /** Root1's record of our own container images (appmage_dbus_server/own_images.py): the release's signed description. */
  async _recordOwnImage(version) {
    const { stdout } = await promisify(execFile)("/usr/lib/appmage/appmage-rootctl", ["own-image-record", version], { env: childEnvironment(), timeout: 310_000, encoding: "utf8" });
    return JSON.parse(stdout);
  }

  /**
   * The fingerprint of our container image of a release, fetched when it isn't here. Only root's record says which image that
   * is: the request names a version and nothing else, and an image under the right name that isn't on the record is not used.
   */
  async _ensureOwnContainerImage(version) {
    if (typeof version !== "string" || !/^\d{1,4}(\.\d{1,4}){1,3}(-[a-z0-9.]{1,20})?$/u.test(version)) throw Object.assign(new Error("That is not a version of AppMageOS."), { code: "IMAGE_REQUIRED" });
    this._ownImages ||= new Map();
    if (!this._ownImages.has(version)) this._ownImages.set(version, this._fetchOwnContainerImage(version).finally(() => this._ownImages.delete(version)));
    return this._ownImages.get(version);   // several guests at once wait for one download
  }

  async _fetchOwnContainerImage(version) {
    const alias = `appmageos-container-${version}`;
    const find = async (address) => { try { return await this.incus._request("GET", address); } catch (error) { if (error?.statusCode === 404) return null; throw error; } };
    const named = await find(`/1.0/images/aliases/${alias}`);
    const image = named && await find(`/1.0/images/${named.target}`);
    if (await isOwnContainerImage(image, this.ownImages)) return image.fingerprint;   // needs no portal

    let described;
    try { described = await this._recordOwnImage(version); } catch (error) {
      const said = String(error.stderr || error.message).trim();
      this.log.error("The container image of a release was not accepted", { version, error: said });
      throw Object.assign(new Error(said), { code: "IMAGE_REFUSED" });
    }
    const { fingerprint } = described;
    // The name moves to it; what the name stood for stays: it isn't ours to remove, or the pool may go back to it.
    if (await find(`/1.0/images/${fingerprint}`)) { await this._nameImage(alias, fingerprint); return fingerprint; }
    const portal = (await (await this.appServer.getService("OSSupernet")).getPortalUrl()).replace(/\/+$/u, "");
    const folder = await this._newImageFolder();
    try {
      const files = [];
      for (const { file, sha256, size } of [described.metadata, described.rootfs]) {
        const target = path.join(folder, path.basename(file));
        // Root has fetched the description from the same portal and refuses http, except on a development image.
        await this._downloadFile(`${portal}/artifacts/public/updates/releases/${version}/${file}`, target, { httpsOnly: portal.startsWith("https:") });
        const hash = createHash("sha256");
        for await (const chunk of createReadStream(target)) hash.update(chunk);
        if ((await stat(target)).size !== size || hash.digest("hex") !== sha256) throw Object.assign(new Error(`${file} is not the file the release describes.`), { code: "IMAGE_REFUSED" });
        files.push(target);
      }
      await this._placeImage({ metadata: files[0], image: files[1], fingerprint, alias, properties: { [OWN_IMPORT_KEY]: version } });
    } finally { await rm(folder, { recursive: true, force: true }).catch(() => {}); }
    if (!(await isOwnContainerImage(await find(`/1.0/images/${fingerprint}`), this.ownImages))) throw Object.assign(new Error("The imported image is not the one the release describes."), { code: "IMAGE_REFUSED" });
    await this._removeOldOwnImages();
    return fingerprint;
  }

  /** The container images imported here that root's record no longer names, whatever they are called. Containers made from them have their own files. */
  async _removeOldOwnImages() {
    try {
      for (const image of await this.incus._request("GET", "/1.0/images?recursion=1")) {
        if (image.properties?.[OWN_IMPORT_KEY] && !(await isRecordedImage(image.fingerprint, this.ownImages))) await this.incus._request("DELETE", `/1.0/images/${image.fingerprint}`);
      }
    } catch (error) { this.log.warn(`An earlier container image was not removed: ${error.message}`); }
  }

  /** A trial's container starts only while this host allows containers and its image is on root's record: after either was taken back it isn't started again. */
  async _refuseUnwantedContainer(name) {
    const { type, config = {} } = await this.incus.getInstance(name);
    if (type !== "container") return;
    await this._requireContainersAllowed();
    if (!(await isRecordedImage(config["volatile.base_image"], this.ownImages))) {
      throw Object.assign(new Error("The image of this container is no longer accepted on this computer."), { code: "IMAGE_REFUSED" });
    }
  }

  async _requireContainersAllowed() {
    if (!(await this.trialGuests.allowsContainers())) throw Object.assign(new Error("This host runs trials only in virtual machines."), { code: "CONTAINERS_NOT_ALLOWED" });
  }

  /** An AppMageOS image a new machine needs is fetched first; without it the creation says what is missing. */
  async _ensureSourceImage(source) {
    const alias = source?.alias || source?.reference || "appmageos-dev";
    if (typeof alias !== "string" || !alias.toLowerCase().includes("appmageos")) return;
    try { await this._ensureAppMageOsImage(alias, source || {}); } catch (error) {
      if (source?.sha256 || source?.metadataSha256 || source?.fingerprint) throw error; // never the one that happens to have the name
      this.log.warn(`Failed to auto-ensure Incus image '${alias}': ${error.message}`);
    }
  }

  /** `start` with the guest bound to an isolated network's approved policy, and checked before and after. */
  async _startIsolated(payload, start) {
    await this._refuseQuarantined();
    await this._withNetworkLock(payload.network, async () => {
      await bindInstance(this.incus, { instance: payload.name, network: payload.network, revision: payload.networkRevision || null, hostAddresses: this._hostAddresses() });
      await start();
      // Started: the effective state is checked once more before anyone is shown the guest;
      // anything that changed under it stops it.
      try {
        await assertAdmission(this.incus, { instance: payload.name, revision: payload.networkRevision, hostAddresses: this._hostAddresses() });
      } catch (err) {
        // Cut its network, then force-stop it; whatever happened, the host takes no more
        // isolated guests until an operator resolves it.
        const outcome = await cutInstance(this.incus, payload.name, this.log);
        await this._quarantine({ instance: payload.name, network: payload.network, reason: String(err.message).slice(0, 200), ...outcome });
        this.log.error(`isolation breach: ${payload.name} failed its post-start check (cut=${outcome.cut} stopped=${outcome.stopped}); host quarantined`);
        throw new IsolationError(`${payload.name} failed its isolation check after starting (network cut: ${outcome.cut}, stopped: ${outcome.stopped}). This host takes no isolated guests until it is resolved.`, "ISOLATION_BREACH");
      }
    });
  }

  /**
   * A job on a trial's guest, for which nobody was asked: straight in Incus, never through a person's Machines, and only
   * what a trial needs. A new one is a virtual machine from an image, or a container of our own image of a release
   * (source type "appmageos-container"); it runs only on the isolated network. Resolves with
   * null for `config`, which is the same for every machine.
   */
  async _trialGuestJob(step, payload, jobId) {
    const { name } = payload;
    if (step !== "create" && !(await this.trialGuests.admits({ name, step, named: payload.ownerUser || null }))) {
      throw Object.assign(new Error("This is not a guest of a trial on this computer."), { code: "NOT_A_TRIAL_GUEST" });
    }
    switch (step) {
      case "create": {
        const container = payload.source?.type === "appmageos-container";
        if (container) await this._requireContainersAllowed();
        const alias = payload.source?.alias;
        if (!container && (typeof alias !== "string" || !alias)) throw Object.assign(new Error("No image was chosen for this machine."), { code: "IMAGE_REQUIRED" });
        if (!container) assertImageName(alias);
        const { cpu, memory, disk } = payload.hardware || {};
        const size = (value, fallback) => (/^\d{1,5}(\.\d{1,2})?\s?(MiB|GiB|MB|GB)$/u.test(String(value || "")) ? String(value) : fallback);
        const { fingerprint } = container ? { fingerprint: await this._ensureOwnContainerImage(payload.source.version) } : await this._ensureAppMageOsImage(alias, payload.source);
        await this.trialGuests.make({ name, user: payload.ownerUser, jobId }, (record) => this.incus.createInstance({
          name, runtimeType: container ? "incus-container" : "incus-vm", ephemeral: false, source: { type: "image", fingerprint }, ...(container ? { requireOwnImage: true } : {}),
          hardware: {
            cpu: { cores: Number.isInteger(cpu?.cores) && cpu.cores > 0 && cpu.cores <= 64 ? cpu.cores : 2 },
            memory: { sizeString: size(memory?.sizeString, "4GiB") }, disk: { sizeString: size(disk?.sizeString, "20GiB") }, ...(container ? {} : { gpu: { type: "virgl" } }),
          },
          config: {
            "user.appmage.environment": "Trials", "user.appmage.workload": "Trials", "user.appmage.owner": payload.ownerUser,
            "boot.autostart": "false", // never by itself after a restart of the host: only through the checks of "start"
            "user.appmage.managed_by": "command-execution-service", ...(container ? { "limits.processes": "4096" } : {}), ...record,
          },
        }));
        return { ok: true, name, status: "created" };
      }
      case "start":
        if (!payload.network) throw new IsolationError("A trial's guest starts only on its isolated network.", "NETWORK_NOT_ISOLATED");
        await this._refuseUnwantedContainer(name);
        await this._startIsolated(payload, () => this.incus.startInstance(name));
        return { ok: true, name, status: "started" };
      case "stop":
        await this.incus.stopInstance(name, Boolean(payload.force));
        return { ok: true, name, status: "stopped" };
      case "restart":
        await this._refuseUnwantedContainer(name);
        await assertAdmission(this.incus, { instance: name, hostAddresses: this._hostAddresses() });
        await this.incus.restartInstance(name);
        return { ok: true, name, status: "restarted" };
      case "destroy":
        await this.trialGuests.destroy(name);
        return { ok: true, name, status: "destroyed" };
      default: return null;
    }
  }

  /** The trial account's guests, which no person's Machines lists. */
  async _trialGuestsOf(user, uid) {
    if (await this.trialGuests.trialUser() !== user) return [];
    return (await this.trialGuests.list(user)).map(({ name, type, status, needsAdministrator }) => ({
      id: name, name, runtimeName: name, type, ownerUser: user, ownerUid: uid, status, config: {}, ...(needsAdministrator ? { needsAdministrator } : {}),
    }));
  }

  /** `trialGuest`: DeviceDesktopGate allowed this job as one on a trial's guest. Never read from the job itself. */
  async executeJob(job, { trialGuest = false } = {}) {
    const { jobId, operation, payload = {} } = job || {};
    if (!operation) {
      throw new Error("Missing required 'operation' in job request");
    }

    if (!JOB_OPERATIONS.includes(operation)) throw new Error(`Unsupported or untrusted remote operation: '${operation}'`);
    this.log.info(`Executing remote job ${jobId || 'untracked'}: operation=${operation}`);
    if (AUDITED.test(operation)) {
      const target = String(payload.name || payload.network || payload.reference || "").replace(/[^\w.:@/-]/gu, "").slice(0, 80);
      this.log.info(`job.audit op=${operation} target=${target || "-"} owner=${String(payload.ownerUser || "").replace(/[^\w.-]/gu, "").slice(0, 32) || "-"} job=${String(jobId || "-").slice(0, 64)}`);
    }

    if (trialGuest) {
      const done = await this._trialGuestJob(operation.slice("machines.instance.".length), payload, jobId);
      if (done) return done;
    }

    switch (operation) {
      case "machines.instance.create": {
        if (!payload.name) throw new Error("Missing required 'name' in machines.instance.create payload");
        const uid = await this._jobUid(payload);
        let created = false;
        let lastError = null;

        await this._ensureSourceImage(payload.source);

        // 1. Register as a Machines component in the requested environment/
        //    workload. This both provisions the VM (via ComponentManager ->
        //    IncusProvider) and makes it show up in the Machines workload view
        //    (e.g. the "Trials" workload). Skipped only when the Machines RPC
        //    surface is unreachable (headless host, no session).
        try {
          const component = await this._ensureMachinesComponent(payload, uid);
          if (component?.id) {
            created = true;
            this.log.info(`Registered instance '${payload.name}' as component ${component.id} in workload '${payload.workloadName || payload.environmentName || "Default"}'`);
          }
        } catch (err) {
          lastError = err;
          this.log.warn(`Machines component registration failed, falling back to raw IncusProvider: ${err.message}`);
        }

        // 2. Direct IncusProvider execution (headless daemon fallback). The VM
        //    still carries user.appmage.* tags so a later reconcile can adopt it.
        if (!created) {
          try {
            const spec = {
              name: payload.name,
              runtimeType: payload.runtimeType || "incus-vm",
              ephemeral: Boolean(payload.ephemeral),
              source: payload.source || { type: "image", alias: "appmageos-dev" },
              hardware: payload.hardware || {
                cpu: { cores: 2 },
                memory: { sizeString: "4GiB" },
                disk: { sizeString: "20GiB" },
                gpu: { type: "virgl" }
              },
              config: {
                "user.appmage.environment": payload.environmentName || "Default",
                "user.appmage.workload": payload.workloadName || payload.environmentName || "Default",
                "user.appmage.owner": payload.ownerUser || "",
                "user.appmage.managed_by": "command-execution-service"
              }
            };
            const result = await this.incus.createInstance(spec);
            if (result?.error) throw new Error(result.error);
            created = true;
          } catch (incusErr) {
            this.log.error(`IncusProvider createInstance failed: ${incusErr.message}`);
            throw new Error(`Failed to create instance: ${incusErr.message}${lastError ? ` (component path: ${lastError.message})` : ""}`);
          }
        }

        return { ok: true, name: payload.name, status: "created" };
      }

      case "machines.instance.start": {
        if (!payload.name) throw new Error("Missing required 'name' in machines.instance.start payload");
        const uid = await this._jobUid(payload);
        // A start that names an isolated network: bound to the approved policy revision and checked
        // under the network's lock (a reconcile can't run between), then started; both start paths
        // re-check at IncusProvider.startInstance from what Incus reports (fail closed, §9.4 / G8).
        const start = async () => {
          try {
            await this._runOsCfg(["machines", "component", "start", payload.name], { APPMAGE_UID: String(uid) });
          } catch (err) {
            if (err instanceof IsolationError || /NETWORK_NOT_ISOLATED|Refusing to start/u.test(String(err?.message))) throw err;
            this.log.debug(`os-cfg start failed, trying IncusProvider: ${err.message}`);
            await this.incus.startInstance(payload.name);
          }
        };
        if (payload.network) {
          await this._startIsolated(payload, start);
        } else {
          await start();
        }
        return { ok: true, name: payload.name, status: "started" };
      }

      case "machines.instance.stop": {
        if (!payload.name) throw new Error("Missing required 'name' in machines.instance.stop payload");
        const uid = await this._jobUid(payload);
        try {
          const args = ["machines", "component", "stop", payload.name];
          if (payload.force) args.push("-f");
          await this._runOsCfg(args, { APPMAGE_UID: String(uid) });
        } catch (err) {
          this.log.debug(`os-cfg stop failed, trying IncusProvider: ${err.message}`);
          await this.incus.stopInstance(payload.name, Boolean(payload.force));
        }
        return { ok: true, name: payload.name, status: "stopped" };
      }

      case "machines.instance.restart": {
        if (!payload.name) throw new Error("Missing required 'name' in machines.instance.restart payload");
        const uid = await this._jobUid(payload);
        try {
          const args = ["machines", "component", "restart", payload.name];
          if (payload.force) args.push("-f");
          await this._runOsCfg(args, { APPMAGE_UID: String(uid) });
        } catch (err) {
          this.log.debug(`os-cfg restart failed, trying IncusProvider: ${err.message}`);
          await this.incus.restartInstance(payload.name);
        }
        return { ok: true, name: payload.name, status: "restarted" };
      }

      // Create or reconcile an isolated-egress network (internet web, DNS, STUN/TURN; never the LAN,
      // mesh or host). Idempotent; the host's own addresses are added to the drop list each time.
      case "machines.network.ensure": {
        await this._refuseQuarantined();
        const result = await this._withNetworkLock(payload.network, () => ensureIsolatedNetwork(this.incus, {
          network: payload.network, acl: payload.acl || undefined, site: payload.site,
          extraDeny: Array.isArray(payload.extraDeny) ? payload.extraDeny : [],
          turnPorts: Array.isArray(payload.turnPorts) ? payload.turnPorts : undefined,
          dnsUpstreams: Array.isArray(payload.dnsUpstreams) ? payload.dnsUpstreams : undefined,
          hostAddresses: this._hostAddresses(),
        }));
        return { ok: true, ...result };
      }

      case "machines.network.status": {
        if (!payload.network) throw new Error("Missing required 'network' in machines.network.status payload");
        const quarantine = await this._readQuarantine();
        return { ok: true, ...(await networkIsolation(this.incus, { network: payload.network, hostAddresses: this._hostAddresses() })), quarantined: quarantine.length > 0, quarantine };
      }

      // An operator resolves a quarantine: refused while any quarantined guest still runs or has a NIC.
      case "machines.network.resolve": {
        const entries = await this._readQuarantine();
        for (const q of entries) {
          const instance = await this.incus.getInstance(q.instance).catch((err) => { if (err?.notFound || err?.statusCode === 404) return null; throw err; });
          const running = instance && String(instance.status || "").toLowerCase() !== "stopped";
          const hasNic = instance && Object.values(instance.expanded_devices || {}).some((d) => d?.type === "nic");
          if (running || hasNic) throw new IsolationError(`${q.instance} is still ${running ? "running" : "attached to a network"}; stop it or remove it first.`, "QUARANTINE_ACTIVE");
        }
        await this._writeQuarantine([]);
        return { ok: true, resolved: entries.map((q) => q.instance) };
      }

      case "machines.instance.config": {
        // Inert `user.*` metadata of an instance (e.g. a one-time provisioning reference the guest
        // reads through /dev/incus at first boot, then cleared). Nothing else is settable here.
        if (!payload.name) throw new Error("Missing required 'name' in machines.instance.config payload");
        await this._jobUid(payload);
        const set = payload.set && typeof payload.set === "object" ? payload.set : {};
        const unset = Array.isArray(payload.unset) ? payload.unset : [];
        const keyOk = (k) => k !== MADE_KEY && /^user\.[a-z0-9][a-z0-9._-]{0,120}$/i.test(String(k));
        for (const [k, v] of Object.entries(set)) {
          if (!keyOk(k)) throw new Error(`Only user.* instance config can be set (got '${k}')`);
          if (typeof v !== "string" || v.length > 4096) throw new Error(`Instance config '${k}' must be a string of at most 4096 characters`);
        }
        for (const k of unset) if (!keyOk(k)) throw new Error(`Only user.* instance config can be unset (got '${k}')`);
        if (Object.keys(set).length) await this.incus.updateInstanceConfig(payload.name, set);
        if (unset.length) await this.incus.unsetInstanceConfig(payload.name, unset);
        return { ok: true, name: payload.name, set: Object.keys(set), unset };
      }

      case "machines.instance.destroy": {
        if (!payload.name) throw new Error("Missing required 'name' in machines.instance.destroy payload");
        const uid = await this._jobUid(payload);
        // Delete the Machines component record (by id, resolved from the engine
        // name) so trial VMs don't leave orphaned entries in the workload view.
        // component delete also removes the underlying engine instance.
        let componentDeleted = false;
        try {
          const scope = payload.scope || "user";
          const cfgEnv = { APPMAGE_UID: String(uid) };
          const all = await this._runOsCfgJson(["machines", "comp", "list", "--scope", scope], cfgEnv);
          const match = Array.isArray(all)
            ? all.find(c => (c.runtimeName || c.name) === payload.name)
            : null;
          if (match?.id) {
            await this._runOsCfg(["machines", "component", "delete", match.id, "--scope", scope], cfgEnv);
            componentDeleted = true;
          }
        } catch (err) {
          this.log.debug(`Machines component delete failed: ${err.message}`);
        }
        if (!componentDeleted) {
          try {
            await this.incus.deleteInstance(payload.name);
          } catch (err) {
            this.log.debug(`IncusProvider deleteInstance failed: ${err.message}`);
          }
        }
        return { ok: true, name: payload.name, status: "destroyed" };
      }

      case "machines.instance.status": {
        if (!payload.name) throw new Error("Missing required 'name' in machines.instance.status payload");
        try {
          const state = await this.incus.getInstanceState(payload.name);
          return {
            ok: true,
            data: {
              name: payload.name,
              exists: true,
              status: String(state?.status || "unknown").toLowerCase(),
              statusCode: state?.status_code ?? null
            }
          };
        } catch (err) {
          // A definite Incus 404 is terminal. Transport, agent and daemon
          // failures must propagate so callers preserve the trial rather than
          // converting an observation failure into a destructive "missing".
          if (/\bnot found\b/i.test(err?.message || "")) {
            return {
              ok: true,
              data: { name: payload.name, exists: false, status: "missing", statusCode: null }
            };
          }
          throw err;
        }
      }

      case "machines.image.list": {
        let rawList = [];
        try {
          rawList = await this.incus._request("GET", "/1.0/images?recursion=1");
        } catch (err) {
          this.log.warn(`Incus image list failed: ${err.message}`);
          rawList = [];
        }

        const own = new Set();
        for (const img of rawList || []) if (await isOwnContainerImage(img, this.ownImages)) own.add(img.fingerprint);
        const images = (rawList || []).map(img => {
          const aliases = (img.aliases || []).map(a => a.name);
          return {
            fingerprint: img.fingerprint,
            aliases,
            type: img.type,
            architecture: img.architecture,
            sizeBytes: img.size || 0,
            description: img.properties?.description || "",
            sha256: img.properties?.[DISK_KEY] || null,
            metadataSha256: img.properties?.[METADATA_KEY] || null,
            own: own.has(img.fingerprint), // AppMageOS itself as a container, on root's record
            createdAt: img.created_at || null
          };
        });

        const targetAlias = payload.alias || payload.reference || "appmageos-dev";
        const isPresent = images.some(img =>
          img.aliases.includes(targetAlias) ||
          img.aliases.includes(targetAlias.replace(/^images:/, "")) ||
          (targetAlias.toLowerCase().includes("appmageos") && img.aliases.some(a => a.toLowerCase().includes("appmageos")))
        );

        return {
          ok: true,
          images,
          trialContainers: await this.trialGuests.allowsContainers(), // this host makes its trials as containers
          targetAlias,
          isPresent,
          // The portal gives trials only to a host that says so: an older agent, or a computer without the mark, doesn't.
          trialHost: (await this.trialGuests.trialUser()) !== null
        };
      }

      case "machines.image.pull": {
        if (payload.source?.type === "appmageos-container") {
          await this._requireContainersAllowed();
          return { ok: true, status: "ready", fingerprint: await this._ensureOwnContainerImage(payload.source.version) };
        }
        const reference = payload.reference || payload.alias || "appmageos-dev";
        const isVm = payload.vm !== false;
        const cleanRef = reference.replace(/^images:/, "");
        this.log.info(`Pulling Incus image reference=${reference} vm=${isVm}`);

        // On a host for trials every image is one that can be checked, whatever it is called.
        if (await this.trialGuests.trialUser()) return await this._ensureAppMageOsImage(reference, payload);

        // An AppMageOS release given as its two files and/or with a digest: downloaded, checked
        // and imported here under exactly this alias.
        if (reference.toLowerCase().includes("appmageos") && (payload.metadataUrl || payload.sha256 || payload.metadataSha256 || payload.fingerprint)) {
          return await this._ensureAppMageOsImage(cleanRef, payload);
        }

        // 1. Check if image is already present in Incus image store
        try {
          const rawList = await this.incus._request("GET", "/1.0/images?recursion=1");
          const exists = (rawList || []).some(img =>
            (img.aliases || []).some(a => a.name === cleanRef || a.name === reference) ||
            img.fingerprint === cleanRef
          );
          if (exists) {
            this.log.info(`Image '${reference}' is already present in Incus image store.`);
            return {
              ok: true,
              reference,
              status: "already_present"
            };
          }
        } catch (checkErr) {
          this.log.debug(`Failed to pre-check existing images: ${checkErr.message}`);
        }

        // 2. Prepare pull payload based on source type
        let pullPayload;
        if (payload.url) {
          pullPayload = {
            source: {
              type: "url",
              url: payload.url,
              alias: cleanRef,
              vm: isVm
            }
          };
        } else if (payload.server) {
          pullPayload = {
            source: {
              type: "image",
              mode: "pull",
              server: payload.server,
              protocol: payload.protocol || "simplestreams",
              alias: cleanRef,
              vm: isVm
            }
          };
        } else if (reference.toLowerCase().includes("appmageos")) {
          // Custom in-house OS: Automatically resolve and import from OSPortal via OSSupernet.getPortalUrl()
          return await this._ensureAppMageOsImage(cleanRef, payload);
        } else {
          // Standard public images (e.g. ubuntu/24.04, debian/12)
          pullPayload = {
            source: {
              type: "image",
              mode: "pull",
              server: "https://images.linuxcontainers.org",
              protocol: "simplestreams",
              alias: cleanRef,
              vm: isVm
            }
          };
        }

        const op = await this.incus._request("POST", "/1.0/images", pullPayload);
        if (op?.operation) {
          await this.incus.waitOperation(op.operation, payload.timeoutSeconds || 300);
        }

        return {
          ok: true,
          reference,
          status: "pulled"
        };
      }

      case "machines.instance.list": {
        let allowedUsers = Array.isArray(payload.allowedUsers) && payload.allowedUsers.length
          ? payload.allowedUsers
          : [];

        if (!allowedUsers.length) {
          // No OS users named and not the admin: nobody's VMs (never a fixed fallback user's).
          if (!payload.isAdmin) return { ok: true, data: [] };
          const sysUsers = await this._listSystemUsers();
          allowedUsers = sysUsers.map(u => u.username);
        }

        const allVms = [];
        for (const user of allowedUsers) {
          // A named user that doesn't exist here lists nothing (never the desktop login's VMs).
          let uid;
          try { uid = await this._resolveUserUid(user, { required: true }); } catch { continue; }
          try {
            const rawOutput = await this._runOsCfg(["machines", "component", "list", "--json"], {
              APPMAGE_UID: String(uid)
            });
            const comps = JSON.parse(rawOutput || "[]");
            if (Array.isArray(comps)) {
              for (const comp of comps) {
                // Only return GUI virtual machines (incus-vm)
                if (comp.runtimeType === "incus-vm") {
                  allVms.push({
                    id: comp.id,
                    name: comp.name,
                    runtimeName: comp.runtimeName || comp.name,
                    type: "virtual-machine",
                    ownerUser: user,
                    ownerUid: uid,
                    status: comp.live?.providerStatus || comp.live?.health || "stopped",
                    config: {
                      "limits.cpu": comp.hardware?.cpu?.cores || "2",
                      "limits.memory": comp.hardware?.memory?.sizeString || "2GiB",
                      gpu: comp.hardware?.gpu?.type || "virgl"
                    },
                    live: comp.live
                  });
                }
              }
            }
          } catch (err) {
            this.log.warn(`Failed to query os-cfg components for user ${user} (uid ${uid}): ${err.message}`);
          }
          const listed = new Set(allVms.map((vm) => vm.runtimeName));
          allVms.push(...(await this._trialGuestsOf(user, uid)).filter((vm) => !listed.has(vm.runtimeName)));
        }
        return { ok: true, data: allVms };
      }

      case "stream.start": {
        const remoteSvc = await this.appServer.getService("RemoteSessionService");
        const session = await remoteSvc.requestSession(payload);
        return { ok: true, data: session };
      }

      case "stream.stop": {
        if (!payload.sessionId) throw new Error("Missing 'sessionId' in stream.stop");
        const remoteSvc = await this.appServer.getService("RemoteSessionService");
        await remoteSvc.closeSession(payload.sessionId);
        return { ok: true, sessionId: payload.sessionId, status: "closed" };
      }

      case "system.info": {
        const totalMem = os.totalmem();
        const freeMem = os.freemem();
        const cpus = os.cpus();
        const loadAvg = os.loadavg();
        return {
          ok: true,
          data: {
            hostname: os.hostname(),
            platform: os.platform(),
            arch: os.arch(),
            uptime: os.uptime(),
            cpuCount: cpus.length,
            cpuModel: cpus[0]?.model || "unknown",
            loadAvg,
            totalMemoryBytes: totalMem,
            freeMemoryBytes: freeMem,
            usedMemoryPercent: Math.round(((totalMem - freeMem) / totalMem) * 100)
          }
        };
      }

      case "system.users.list": {
        const users = await this._listSystemUsers();
        return { ok: true, data: users };
      }

      case "system.oscfg.exec": {
        const { subcmd, args = [] } = payload;
        const allowedSubcmds = new Set(["accounts", "network", "system", "version"]);
        if (!subcmd || !allowedSubcmds.has(subcmd)) {
          throw new Error(`Disallowed or unknown os-cfg command: '${subcmd}'`);
        }
        const { execFile } = await import("node:child_process");
        const { promisify } = await import("node:util");
        const execFileAsync = promisify(execFile);
        const { stdout } = await execFileAsync("/usr/bin/bun", ["src/bin/os-cfg.js", subcmd, ...args], {
          env: childEnvironment(),
          cwd: "/usr/share/appmage/system-ui-server",
          timeout: 10_000,
          encoding: "utf8"
        });
        return { ok: true, output: stdout.trim() };
      }



      case "system.console.status": {
        const { execFile } = await import("node:child_process");
        const { promisify } = await import("node:util");
        const execFileAsync = promisify(execFile);
        let activeUser = null;
        let consoleState = "login_screen";
        let isLocked = false;
        try {
          const { stdout } = await execFileAsync("loginctl", ["list-sessions", "--json=short"], { timeout: 3000, encoding: "utf8" });
          const sessions = JSON.parse(stdout.trim() || "[]");
          const seat0Session = sessions.find(s => s.seat === "seat0" || s.tty?.startsWith("tty"));
          if (seat0Session) {
            const uid = Number(seat0Session.uid);
            // uid range: accounts of the installed system
            if (uid >= 1000 && uid < 65534) {
              activeUser = seat0Session.user || null;
              consoleState = "active_desktop";
            }
          }
        } catch {}
        return {
          ok: true,
          data: {
            consoleState,
            activeUser,
            isLocked
          }
        };
      }

      case "system.console.switch-user":
        return this._rootAction(operation, "switchConsoleUser", "return to the login screen", "Console returned to login screen");

      case "system.console.logout":
        return this._rootAction(operation, "logoutConsoleUser", "log out the signed-in person", "Console user logged out");

      case "system.console.lock":
        return this._rootAction(operation, "lockConsole", "lock its screen", "Console lock requested");

      case "system.power.reboot":
        return this._rootAction(operation, "reboot", "restart", "System reboot initiated");

      case "system.power.shutdown":
        return this._rootAction(operation, "poweroff", "shut down", "System shutdown initiated");

      default:
        throw new Error(`Unsupported or untrusted remote operation: '${operation}'`);
    }
  }

  async _adminUserNames(execFileAsync, readFile) {
    let groupContent = "";
    try {
      ({ stdout: groupContent } = await execFileAsync("getent", ["group"], { timeout: 3000, encoding: "utf8" }));
    } catch {
      try { groupContent = await readFile("/etc/group", "utf8"); } catch {}
    }
    const adminGroups = new Set(["wheel", "sudo", "admin"]);
    const adminUsers = new Set(["root"]);
    for (const line of groupContent.split("\n")) {
      const parts = line.trim().split(":");
      if (parts.length >= 4 && adminGroups.has(parts[0])) {
        for (const m of parts[3].split(",").map(x => x.trim()).filter(Boolean)) adminUsers.add(m);
      }
    }
    return adminUsers;
  }

  /** The homed accounts, or the classic ones when there are none; `everyone`: both, and not knowing throws. */
  async _listSystemUsers({ everyone = false } = {}) {
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const { readFile } = await import("node:fs/promises");
    const execFileAsync = promisify(execFile);

    // Administrators are root and members of wheel/sudo/admin, for homed and classic accounts alike.
    const adminUsers = await this._adminUserNames(execFileAsync, readFile);

    const homed = [];
    // 1. Check systemd-homed accounts first (native AppMageOS user accounts)
    try {
      const { stdout } = await execFileAsync("homectl", ["list", "--json=short"], { timeout: 3000, encoding: "utf8" });
      const homeUsers = JSON.parse(stdout.trim() || "[]");
      if (Array.isArray(homeUsers) && homeUsers.length > 0) {
        homed.push(...homeUsers.map(u => ({
          username: u.name,
          uid: u.uid,
          gid: u.gid,
          home: u.home || "",
          shell: u.shell || "",
          gecos: u.realname || "",
          isAdmin: adminUsers.has(u.name)
        })));
        if (!everyone) return homed;
      }
    } catch {}

    // 2. Fallback to getent passwd
    let passwdContent = "";

    try {
      const { stdout } = await execFileAsync("getent", ["passwd"], { timeout: 3000, encoding: "utf8" });
      passwdContent = stdout;
    } catch {
      try {
        passwdContent = await readFile("/etc/passwd", "utf8");
      } catch (err) {
        if (everyone) throw err;
        this.log.warn(`Failed to read passwd: ${err.message}`);
        return [];
      }
    }

    const ignoredUsers = new Set([
      "nobody", "greeter", "appmage", "appmage-agent", "user-session-gateway",
      "daemon", "bin", "root", "systemd-coredump", "systemd-network", "systemd-resolve"
    ]);
    const users = homed;
    for (const line of passwdContent.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const [username, , uidStr, gidStr, gecos, home, shell] = trimmed.split(":");
      if (!username || ignoredUsers.has(username)) continue;
      const uid = Number(uidStr);
      const gid = Number(gidStr);
      const shellName = shell ? shell.split("/").pop() : "";
      if (shellName === "nologin" || shellName === "false") continue;

      // Regular human desktop users (UID >= 1000 and < 65534, excluding live installer account)
      // uid range: accounts of the installed system
      if (uid >= 1000 && uid < 65534 && username !== "appmage" && !homed.some((user) => user.uid === uid)) {
        users.push({
          username,
          uid,
          gid,
          home: home || "",
          shell: shell || "",
          gecos: (gecos || "").split(",")[0],
          isAdmin: adminUsers.has(username)
        });
      }
    }
    return users;
  }
}
