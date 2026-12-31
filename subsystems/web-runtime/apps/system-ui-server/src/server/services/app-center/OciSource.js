import { AppProvider, inUse, taskOptions } from "./AppProvider.js";
import { READY, asks, assertReady, waits } from "./AutomaticUpdates.js";
import { shellQuote } from "../../ai/sandbox/AgentSandbox.js";
import path from "node:path";
import fs from "node:fs";
import { catalogSize, formatCatalogSize } from "./AppProvider.js";

// Narrow, curated allowlist a catalog entry may opt into -- never a route to
// anything resembling --privileged. CHOWN/SETUID/SETGID/DAC_OVERRIDE/FOWNER
// cover the standard docker-entrypoint privilege-drop pattern (prep
// data/cache dirs as root-in-container, then setuid/setgid to a service
// user) used by most popular images (nginx, postgres, mysql, redis, ...).
// NET_BIND_SERVICE covers images that listen on a privileged (<1024) port
// inside the container regardless of the published host port. Every
// container still runs with --cap-drop=all as the baseline and only gets
// exactly what its own catalog entry declares needing.
const ALLOWED_OCI_CAPABILITIES = new Set(["CHOWN", "SETUID", "SETGID", "DAC_OVERRIDE", "FOWNER", "NET_BIND_SERVICE"]);

/** "docker.io/library/redis:7.4-alpine" → "7.4-alpine"; an image named by its content → the start of its digest. */
const imageTag = image => { const [, tag, digest] = /(?::([^:/@]+)|@sha256:([a-f0-9]{12})[a-f0-9]*)$/u.exec(String(image || "")) || []; return tag || digest || ""; };

/** What a person can tell apart: the line the image belongs to, and the start of the digest when it is named by one. */
const imageVersion = ({ image, line }) => line && line !== imageTag(image) ? `${line} · ${imageTag(image).slice(0, 8)}` : imageTag(image);
const imageName = image => String(image || "").replace(/(?:@sha256:[a-f0-9]+|:[^:/@]+)$/u, "");

export class OciSource extends AppProvider {
  static definition = { formatName: "Container", launcher: false, id: "oci", name: "Containers", icon: "boxes", runtimeType: "oci", executable: "podman", fast: true };
  static repository = { provider: "oci", id: "appmage-containers", name: "AppMage Curated Containers", portalPath: "/public/app-center/catalogs/oci.json", enabled: true, systemDefault: true, managedBy: "osportal", catalogRevision: 3 };

  async browse(query = "") {
    const repository = await this.center.enabledRepository("oci", "appmage-containers");
    if (!repository) return [];
    // Every catalog provider must degrade to an empty list on failure, never
    // throw past this point -- confirmed live 2026-08-19: some caller of
    // this method (outside browse()'s Promise.allSettled protection) awaited
    // it directly, so an unreachable portal became an unhandled rejection
    // that crashed the whole user-session-server process (repeatedly, on a
    // restart loop, dropping every open window's RPC connection each time).
    // Matches the same safe-degrade pattern browseAppMage already used.
    try {
      const catalog = await this.center.loadManagedCatalog(repository, "oci.json", 5 * 60 * 1000);
      if (catalog.schemaVersion !== 1 || !Array.isArray(catalog.containers)) throw new Error("Unsupported container catalog schema.");
      const installed = new Map((await this.installed()).map(item => [item.id, item]));
      const needle = query.trim().toLowerCase();
      return catalog.containers.map(record => this.validateOciCatalogRecord(record, repository)).filter(record =>
        !needle || `${record.id} ${record.name} ${record.description}`.toLowerCase().includes(needle)
      ).map(record => {
        const mine = installed.get(record.id);
        return { ...record, ...(mine || {}), installed: Boolean(mine), updateAvailable: Boolean(mine) && mine.image !== record.image };
        // A line without updates is for those who have it. A new installation starts on its successor.
      }).filter(record => record.installed || !record.supportEnded);
    } catch (error) {
      this.center.log.warn(`browseOci failed, returning empty list: ${error.message}`);
      return Object.assign([], { _providerError: error.message });
    }
  }

  /** Installed containers for which the catalog names another image now. The catalog, not a registry, decides what is approved. */
  async updates() {
    const installed = await this.installed();
    if (!installed.length) return [];
    const { repository, containers } = await this.approvedContainers();
    return installed.flatMap(mine => {
      const raw = containers.find(item => item.id === mine.id);
      const record = raw && this.validateOciCatalogRecord(raw, repository);
      return !record || record.image === mine.image ? [] : [{ ...mine, updateAvailable: true, installedVersion: imageVersion(mine), version: imageVersion(record) }];
    });
  }

  async automatic({ id }) {
    const { repository, containers } = await this.approvedContainers();
    const raw = containers.find(item => item.id === id);
    return raw ? this.withoutPerson(this.validateOciCatalogRecord(raw, repository)) : asks("unknown");
  }

  /** What the installed container has is read from its definition, which is what runs. */
  async withoutPerson(next) {
    const definition = await fs.promises.readFile(this.ociQuadletPath(next.id), "utf8").catch(() => "");
    const all = pattern => new Set([...definition.matchAll(pattern)].map(match => match[1]));
    const [image] = all(/^Image=(.+)$/gmu);
    if (!image) return asks("unknown");
    if (imageName(image.trim()) !== imageName(next.image)) return asks("name");
    // A new version can change its data so that the one before can't read it.
    if (next.volumes.length || /^Volume=/mu.test(definition)) return asks("keeps-data");
    const had = new Set([...all(/^PodmanArgs=--cap-add=(\w+)\s*$/gmu), ...all(/^PublishPort=\S*?:(\d+\/\w+)\s*$/gmu)]);
    const added = [...next.capabilities, ...next.ports.map(port => `${port.containerPort}/${port.protocol}`)].filter(name => !had.has(name));
    if (added.length) return asks("permissions", added);
    return (await this.inspectOciContainer(next.id))?.running ? waits("in-use") : READY;
  }

  /** The catalog's word on what is installed: a line, or a whole app, that gets no more updates, with the entry that follows it, if any. From the saved copy, so that Library doesn't wait. */
  async ended() {
    try {
      const repository = await this.center.enabledRepository("oci", "appmage-containers");
      const { containers = [], retired = [] } = await this.center.loadManagedCatalog(repository, "oci.json", Infinity, { offline: true });
      const offered = new Set(containers.filter(record => record.supportEnded !== true).map(record => record.id));
      return new Map([...retired.map(id => [id, null]),
        ...containers.filter(record => record.supportEnded === true).map(record => [record.id, offered.has(record.successor) ? record.successor : null])]);
    } catch { return new Map(); }
  }

  async approvedContainers() {
    const repository = await this.center.enabledRepository("oci", "appmage-containers");
    const catalog = repository ? await this.center.loadManagedCatalog(repository, "oci.json", 5 * 60 * 1000) : null;
    return { repository, containers: catalog?.containers || [] };
  }

  validateOciCatalogRecord(record, repository = {}) {
    const id = String(record?.id || "").trim();
    const image = String(record?.image || "").trim();
    if (!/^[a-z0-9][a-z0-9._-]{1,80}$/.test(id)) throw new Error(`Invalid curated container id: ${id || "missing"}`);
    if (!/^[a-z0-9.-]+(?::[0-9]+)?\/[a-z0-9][a-z0-9._/-]*(?::[a-zA-Z0-9._-]+|@sha256:[a-f0-9]{64})$/.test(image)) {
      throw new Error(`Container ${id} must use a fully qualified, versioned OCI image reference.`);
    }
    if (/:latest$/.test(image)) throw new Error(`Container ${id} must not use a mutable latest tag.`);
    if (record.privileged || record.hostNetwork || record.hostPid || record.hostIpc || record.devices?.length || record.hostPaths?.length) {
      throw new Error(`Container ${id} requests host privileges forbidden by AppMageOS.`);
    }
    const ports = (record.ports || []).map(port => ({
      containerPort: Number(port.containerPort), protocol: port.protocol === "udp" ? "udp" : "tcp"
    }));
    if (ports.some(port => !Number.isInteger(port.containerPort) || port.containerPort < 1 || port.containerPort > 65535)) throw new Error(`Container ${id} has an invalid port.`);
    const volumes = (record.volumes || []).map(volume => ({ name: String(volume.name || "data"), target: String(volume.target || "") }));
    if (volumes.some(volume => !/^[a-z0-9][a-z0-9._-]*$/.test(volume.name) || !/^\/[A-Za-z0-9._/-]+$/.test(volume.target))) throw new Error(`Container ${id} has an invalid managed volume.`);
    const environment = Object.fromEntries(Object.entries(record.environment || {}).map(([key, value]) => {
      if (!/^[A-Z_][A-Z0-9_]*$/.test(key) || typeof value !== "string") throw new Error(`Container ${id} has invalid environment metadata.`);
      return [key, value];
    }));
    const capabilities = [...new Set((record.capabilities || []).map(String))];
    const invalidCapability = capabilities.find(cap => !ALLOWED_OCI_CAPABILITIES.has(cap));
    if (invalidCapability) throw new Error(`Container ${id} requests an unsupported capability: ${invalidCapability}`);
    const website = String(record.website || "").trim();
    if (website && !/^https:\/\//.test(website)) throw new Error(`Container ${id}'s website must be an HTTPS URL.`);
    const sizeBytes = catalogSize(record.sizeBytes);
    // `Number(null)` coerces to 0 (unlike `Number(undefined)`, which is NaN),
    // so checking Number.isInteger(Number(record.webUiPort)) alone treats an
    // explicitly-null webUiPort as the valid port 0. That only matters
    // because this validator runs on its OWN previously-returned records too
    // (installOci re-validates browseOci's already-validated output, which
    // always carries an explicit `webUiPort: null` property rather than
    // leaving it absent) -- confirmed live 2026-08-16: every container
    // without a real web UI (every toolbox, redis, postgres, mysql, mongodb,
    // mosquitto, ...) failed install with "webUiPort must match one of its
    // declared ports" for exactly this reason. Explicitly exclude null/
    // undefined before the numeric coercion.
    const webUiPort = record.webUiPort != null && Number.isInteger(Number(record.webUiPort)) ? Number(record.webUiPort) : null;
    if (webUiPort !== null && !ports.some(port => port.containerPort === webUiPort)) {
      throw new Error(`Container ${id}'s webUiPort must match one of its declared ports.`);
    }
    if (record.cliCommand !== undefined && (!Array.isArray(record.cliCommand) || record.cliCommand.some(part => typeof part !== "string" || !part))) {
      throw new Error(`Container ${id} has an invalid cliCommand.`);
    }
    const cliCommand = Array.isArray(record.cliCommand) ? record.cliCommand : [];
    return {
      ...record, id, runtimeId: id, image, ports, volumes, environment, capabilities, website, sizeBytes, webUiPort, cliCommand,
      size: formatCatalogSize(sizeBytes),
      command: Array.isArray(record.command) ? record.command.map(String) : [],
      name: record.name || id, description: record.description || "",
      provider: "oci", runtimeType: "oci", contentType: "container",
      repository: repository.id || "appmage-containers", catalogSource: repository.name || "AppMage Curated Containers",
      categories: record.categories || ["development"], available: true, installed: Boolean(record.installed), running: Boolean(record.running),
      installScope: "user", readOnly: Boolean(record.readOnly), featured: Boolean(record.featured)
    };
  }

  ociContainerName(appId) { return `appmage-${String(appId).replace(/[^a-zA-Z0-9_.-]/g, "-")}`; }
  ociVolumeName(appId, volumeName) { return `${this.ociContainerName(appId)}-${String(volumeName).replace(/[^a-zA-Z0-9_.-]/g, "-")}`; }
  ociUnitName(appId) { return `${this.ociContainerName(appId)}.service`; }
  ociEnvironment() {
    // Quadlet is generated and executed by the user manager, whose rootless
    // Podman store follows the user's canonical HOME. App Center itself has a
    // service-private XDG data directory, which must not create a second,
    // invisible Podman store for pulls, volumes, or inspection.
    return {
      ...this.userEnv,
      XDG_CONFIG_HOME: path.join(this.userEnv.HOME, ".config"),
      XDG_DATA_HOME: path.join(this.userEnv.HOME, ".local/share")
    };
  }
  // Podman's user generator reads ~/.config/containers/systemd using the user
  // manager's HOME. AppMage's service-local XDG_CONFIG_HOME points at its
  // durable application state and is intentionally not the generator path.
  ociQuadletPath(appId) { return path.join(this.userEnv.HOME, ".config/containers/systemd", `${this.ociContainerName(appId)}.container`); }

  async inspectOciContainer(appId) {
    try {
      const { stdout } = await this.center.run("podman", ["container", "inspect", this.ociContainerName(appId)], { timeout: 10_000, env: this.ociEnvironment() });
      const value = JSON.parse(stdout)?.[0];
      if (!value) return null;
      // Keyed by container port (not a flat array) so a catalog entry with
      // multiple ports (e.g. gitea's web UI on 3000 + SSH on 22, rabbitmq's
      // broker on 5672 + management UI on 15672) can be looked up by its
      // declared containerPort reliably, instead of relying on object/array
      // insertion order lining up with the catalog's own ports[] order.
      const endpoints = {};
      for (const [key, bindings] of Object.entries(value.NetworkSettings?.Ports || {})) {
        const containerPort = key.split("/")[0];
        const binding = (bindings || []).find(Boolean);
        if (containerPort && binding?.HostIp && (key.endsWith("/tcp") || !endpoints[containerPort])) {
          endpoints[containerPort] = `${binding.HostIp}:${binding.HostPort}`;
        }
      }
      return {
        running: Boolean(value.State?.Running), status: value.State?.Status || "created",
        health: value.State?.Health?.Status || null, containerId: value.Id, imageId: value.Image || null,
        imageDigest: value.ImageDigest || value.Image, endpoints
      };
    } catch { return null; }
  }

  async installed() {
    const state = await this.center.readState();
    const records = Object.values(state.ociContainers || {});
    if (!records.length) return [];
    const ended = await this.ended();
    return Promise.all(records.map(async record => {
      const runtime = await this.inspectOciContainer(record.id);
      return { ...await this.ociRuntimeRecord(record, runtime), supportEnded: ended.has(record.id), successor: ended.get(record.id) || null };
    })).then(items => items.filter(item => item.installed));
  }

  // Only use a freshly inspected loopback binding for the declared web port.
  webUrl(record, runtime) {
    if (!runtime?.running || !record.webUiPort ||
        !record.ports?.some(port => port.containerPort === record.webUiPort && port.protocol === "tcp")) return null;
    const address = runtime.endpoints?.[record.webUiPort];
    const match = typeof address === "string" && /^127[.]0[.]0[.]1:([1-9][0-9]{0,4})$/u.exec(address);
    return match && Number(match[1]) <= 65535 ? "http://" + address + "/" : null;
  }

  async ociRuntimeRecord({ updating: _undo, ...record }, runtime = null) {
    const installed = await fs.promises.access(this.ociQuadletPath(record.id)).then(() => true, () => false);
    const running = Boolean(runtime?.running);
    const status = runtime?.status || "stopped";
    const normalized = this.center.normalizeCatalogRecord({
      ...record, ...(runtime || {}), running, status,
      provider: "oci", runtimeType: "oci", contentType: "container",
      installed, available: true, runtimeState: status,
      removable: true, launchable: false
    });
    // Saved catalog metadata can contain capabilities from an older inventory
    // normalization. Runtime controls must always follow this inspection.
    normalized.capabilities = {
      ...normalized.capabilities,
      launch: installed && Boolean(this.webUrl(record, runtime)),
      start: installed && !running,
      stop: installed && running,
      logs: installed
    };
    return normalized;
  }

  quadletQuote(value) {
    return `"${String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%")}"`;
  }

  renderOciQuadlet(record) {
    const lines = [
      "[Unit]", `Description=${record.name} (AppMageOS curated container)`, "After=network-online.target", "Wants=network-online.target", "",
      "[Container]", `Image=${record.pinnedImage || record.image}`, `ContainerName=${this.ociContainerName(record.id)}`,
      "Label=io.appmage.managed=true", `Label=io.appmage.catalog.id=${record.id}`,
      // Every container starts from zero capabilities; each catalog entry
      // opts into exactly the ones its own image's entrypoint actually needs
      // (see ALLOWED_OCI_CAPABILITIES and validateOciCatalogRecord) rather
      // than granting the same set to every container regardless of need.
      "PodmanArgs=--security-opt=no-new-privileges", "PodmanArgs=--cap-drop=all",
      ...(record.capabilities || []).map(cap => `PodmanArgs=--cap-add=${cap}`),
      `PodmanArgs=--pids-limit=${Number(record.resources?.pids) || 512}`,
      `PodmanArgs=--memory=${record.resources?.memory || "512m"}`,
      `PodmanArgs=--cpus=${Number(record.resources?.cpus) || 1}`
    ];
    if (record.readOnly) lines.push("ReadOnly=true", "Tmpfs=/tmp:rw,noexec,nosuid,size=64m");
    for (const port of record.ports || []) lines.push(`PublishPort=127.0.0.1::${port.containerPort}/${port.protocol}`);
    for (const volume of record.volumes || []) lines.push(`Volume=${this.ociVolumeName(record.id, volume.name)}:${volume.target}:Z`);
    for (const [key, value] of Object.entries(record.environment || {})) lines.push(`Environment=${key}=${this.quadletQuote(value)}`);
    if (record.command?.length) lines.push(`Exec=${record.command.map(value => this.quadletQuote(value)).join(" ")}`);
    lines.push("", "[Service]", "Restart=on-failure", "RestartSec=3", "TimeoutStartSec=900", "TimeoutStopSec=45", "");
    return lines.join("\n");
  }

  async reloadOciUnits() {
    await this.center.run("systemctl", ["--user", "daemon-reload"], { timeout: 30_000 });
  }

  async writeOciQuadlet(record) { return this.writeQuadletText(record.id, this.renderOciQuadlet(record)); }

  async writeQuadletText(appId, text) {
    const target = this.ociQuadletPath(appId);
    await fs.promises.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    const temporary = `${target}.tmp`;
    await fs.promises.writeFile(temporary, text, { mode: 0o600 });
    await fs.promises.rename(temporary, target);
    await this.reloadOciUnits();
    const { stdout } = await this.center.run("systemctl", ["--user", "show", this.ociUnitName(appId), "--property=LoadState", "--value"], { timeout: 30_000 });
    if (stdout.trim() !== "loaded") throw new Error(`Quadlet generator did not load ${this.ociUnitName(appId)}.`);
    return target;
  }

  async installOci(appId) {
    const catalog = await this.browse(appId);
    const selected = catalog.find(item => item.id === appId);
    const record = selected ? this.validateOciCatalogRecord(selected, { id: selected.repository, name: selected.catalogSource }) : null;
    if (!record) throw new Error(`Container ${appId} is not present in the curated catalog.`);
    if (record.installed) throw new Error(`Container ${appId} is already installed.`);
    return this.task("install", appId, async (task, taskRunner) => {
      try {
        // Real bug, found live: this used to check the bare shared parent
        // "/var/lib/appmage/containers" -- root-owned, not this user's to
        // create -- instead of the actual per-user rootless Podman
        // storage.conf graphroot (see OSDesktopInitService.js) this
        // process genuinely has write access to. mkdir'ing the parent
        // failed EACCES on every OCI install, silently degrading to
        // "disk space check skipped" rather than actually reporting real
        // free space.
        await this.center.checkDiskSpace(record.name, record.sizeBytes || 2 * 1024 ** 3, `/var/lib/appmage/containers/${this.userEnv.USER}`);
        await this.pullImage(task, taskRunner, record.image, "missing");
        task.phase = "setup"; task.message = `Registering ${record.name} with systemd…`; taskRunner.updateTask(task, {});
        for (const volume of record.volumes || []) {
          await this.center.run("podman", ["volume", "create", "--ignore", this.ociVolumeName(record.id, volume.name)], { timeout: 30_000, env: this.ociEnvironment() });
        }
        // By digest: what runs changes only when the person updates it, also if something else pulls the same tag.
        const pinned = { ...record, ...await this.keepImage(record.image) };
        await this.writeOciQuadlet(pinned);
        await this.saveOciRecord(appId, { ...pinned, installed: true, installedAt: Date.now() });
      } catch (error) {
        await fs.promises.unlink(this.ociQuadletPath(appId)).catch(() => {});
        await this.reloadOciUnits().catch(() => {});
        throw error;
      }
    });
  }

  /** The long part of an install or update, and the one that can be cancelled: until it is done nothing else has changed. */
  async pullImage(task, taskRunner, image, policy) {
    await this.center.run("podman", ["image", "pull", "--policy", policy, image], { timeout: 15 * 60 * 1000, env: this.ociEnvironment(),
      onChild: child => taskRunner.bindTaskProcess(task, child).catch(error => this.center.log.warn("The download can't be cancelled", { error: error.message })) });
  }

  async uninstallOci(appId) {
    return this.task("uninstall", appId, async () => {
      const installed = (await this.center.readState()).ociContainers?.[appId];
      if (!installed) throw new Error("Container is not installed");
      await this.center.run("systemctl", ["--user", "stop", this.ociUnitName(appId)], { timeout: 120_000 }).catch(() => {});
      await fs.promises.unlink(this.ociQuadletPath(appId));
      await this.reloadOciUnits();
      await this.center.run("podman", ["container", "rm", "--force", this.ociContainerName(appId)], { timeout: 120_000, env: this.ociEnvironment() }).catch(() => {});
      for (const keeper of new Set([installed.keeper, installed.updating?.keeper])) await this.dropImage(keeper);
      const state = await this.center.readState();
      if (state.ociContainers) delete state.ociContainers[appId];
      await this.center.writeState(state, "ociContainers", appId);
    });
  }

  async updateOci(appId, options = {}) {
    if (!appId) throw new Error("Container updates must be applied per workload.");
    const state = await this.center.readState();
    const installed = state.ociContainers?.[appId];
    if (!installed) throw new Error(`Container ${appId} is not installed.`);
    // Re-validate against the RAW catalog entry, not browse()'s output --
    // browseOci merges each catalog record with its already-normalized
    // runtime record (see ociRuntimeRecord/normalizeCatalogRecord), whose
    // `capabilities` field is overwritten into a UI action-permission object
    // ({install, remove, launch, ...}), not the array of Linux capability
    // strings validateOciCatalogRecord expects -- re-validating that shape
    // crashed every update with "(record.capabilities || []).map is not a
    // function".
    const { repository, containers } = await this.approvedContainers();
    const raw = containers.find(item => item.id === appId);
    const record = raw ? this.validateOciCatalogRecord(raw, repository) : null;
    if (!record) throw new Error(`Container ${appId} is no longer approved by the curated catalog.`);
    return this.task("update", appId, async (task, taskRunner) => {
      await this.undoCutOffUpdate(appId);
      if (options.automatic) assertReady(await this.withoutPerson(record));
      const undo = await this.currentVersion(appId, record);
      let kept = null, pulled = false, restarted = false, tried = false;
      try {
        await this.pullImage(task, taskRunner, record.image, "newer");
        pulled = true;
        kept = await this.keepImage(record.image);
        task.phase = "setup"; task.message = `Updating ${record.name} systemd definition…`; taskRunner.updateTask(task, {});
        // The download takes a while, and the person may have started the container meanwhile.
        if (options.automatic && (await this.inspectOciContainer(appId))?.running) throw inUse(record.name);
        // On disk before anything is changed: if the session ends from here on, the next one puts the version before back.
        await this.saveOciRecord(appId, { ...installed, updating: { ...undo, trial: options.automatic === true } });
        const next = { ...record, ...kept };
        await this.writeOciQuadlet(next);
        if (undo.wasRunning) { restarted = true; await this.restartAndCheck(appId); }
        // Nobody is there to notice a version that doesn't run, so it is started once and stopped again.
        else if (options.automatic) { tried = true; await this.restartAndCheck(appId); await this.stopUnit(appId); }
        await this.saveOciRecord(appId, { ...next, installed: true, installedAt: installed.installedAt || Date.now(), updatedAt: Date.now() });
        if (undo.keeper !== kept.keeper) await this.dropImage(undo.keeper);
      } catch (error) {
        this.center.log.warn(`Container ${appId} was not updated`, { code: error.code, error: error.message });
        try {
          if (tried) await this.stopUnit(appId).catch(() => {});
          if (pulled) await this.putBack(appId, undo, restarted);
        } catch (second) {
          this.center.log.error(`The version of ${appId} before the update could not be put back`, { code: second.code, error: second.message });
          throw Object.assign(new Error(`${record.name} was not updated (${error.message}), and the version before does not run: ${second.message}`), { code: "UPDATE_NOT_UNDONE" });
        }
        if (kept && kept.keeper !== undo.keeper) await this.dropImage(kept.keeper);
        if (error.code === "APP_IN_USE") throw error;
        throw Object.assign(new Error(`${record.name} was not updated and the version before is in place: ${error.stderr?.trim() || error.message}`), { code: "UPDATE_UNDONE" });
      }
    }, taskOptions(options));
  }

  async stopUnit(appId) {
    await this.center.run("systemctl", ["--user", "stop", this.ociUnitName(appId)], { timeout: 120_000 });
    // Many programs end with an error code when they are told to stop. A stopped app is not a failed one.
    await this.center.run("systemctl", ["--user", "reset-failed", this.ociUnitName(appId)], { timeout: 30_000 }).catch(() => {});
  }

  /** What an update has to put back: the definition with its image named by content, because a tag can move to the new one. */
  async currentVersion(appId, record) {
    const quadlet = await fs.promises.readFile(this.ociQuadletPath(appId), "utf8");
    const image = /^Image=(.+)$/mu.exec(quadlet)?.[1].trim() || record.image;
    const runtime = await this.inspectOciContainer(appId);
    const { pinnedImage, keeper } = await this.keepImage(image, runtime?.imageId || image);
    return { quadlet: quadlet.replace(/^Image=.*$/mu, () => `Image=${pinnedImage}`), keeper, wasRunning: Boolean(runtime?.running) };
  }

  /**
   * Name IMAGE by the digest it has on this computer now, and give it a tag of its own in the same repository: a newer
   * image taking over its tag would otherwise leave it without a name, and cleaning up images would delete it. LOOKUP is
   * the image itself when the tag may already have moved. One that can't be read stays named as it is.
   */
  async keepImage(image, lookup = image) {
    try {
      const { stdout } = await this.center.run("podman", ["image", "inspect", lookup], { timeout: 30_000, env: this.ociEnvironment() });
      const found = JSON.parse(stdout)[0];
      const repository = image.replace(/(?:@sha256:[a-f0-9]+|:[^:/]+)$/u, "");
      const keeper = `${repository}:appmage-${found.Id.replace(/^sha256:/u, "").slice(0, 12)}`;
      await this.center.run("podman", ["image", "tag", found.Id, keeper], { timeout: 30_000, env: this.ociEnvironment() });
      return { pinnedImage: (found.RepoDigests || []).find(ref => ref.startsWith(`${repository}@sha256:`)) || keeper, keeper };
    } catch (error) {
      this.center.log.warn(`The image ${image} could not be named by its content`, { code: error.code, error: error.message });
      return { pinnedImage: image, keeper: null };
    }
  }

  /** Give up the tag of a version that is no longer needed. Podman deletes the image itself only if nothing else names or uses it. */
  async dropImage(keeper) {
    if (!keeper) return;
    await this.center.run("podman", ["image", "rm", keeper], { timeout: 120_000, env: this.ociEnvironment() })
      .catch(error => this.center.log.debug(`The image ${keeper} stays`, { error: error.message }));
  }

  async saveOciRecord(appId, record) {
    await this.center.writeState({ ociContainers: { [appId]: record } }, "ociContainers", appId);
  }

  async restartAndCheck(appId) {
    await this.center.run("systemctl", ["--user", "restart", this.ociUnitName(appId)], { timeout: 15 * 60 * 1000 });
    await this.assertRuns(appId);
  }

  /** Started is not the same as working: it has to stay up, and its own health check, if it has one, must not fail. */
  async assertRuns(appId) {
    const { interval, stable, limit } = this.settling || { interval: 500, stable: 5000, limit: 90_000 };
    const begin = Date.now();
    let since = null, container = null, runtime = null;
    while (Date.now() - begin < limit) {
      runtime = await this.inspectOciContainer(appId);
      if (runtime?.health === "unhealthy") throw new Error(`${appId} started, but its health check fails.`);
      if (!runtime?.running) since = null;
      else if (since === null || container !== runtime.containerId) { since = Date.now(); container = runtime.containerId; }
      else if (runtime.health !== "starting" && Date.now() - since >= stable) return;
      await new Promise(resolve => setTimeout(resolve, interval));
    }
    // A slow health check that hasn't failed is not a reason to go back; a container that keeps stopping is.
    if (runtime?.running && since !== null && Date.now() - since >= stable) return;
    throw new Error(`${appId} does not stay running.`);
  }

  async putBack(appId, { quadlet }, restart) {
    await this.writeQuadletText(appId, quadlet);
    if (restart) await this.restartAndCheck(appId);
    const record = (await this.center.readState()).ociContainers?.[appId];
    if (!record?.updating) return;
    const { updating, ...installed } = record;
    await this.saveOciRecord(appId, { ...installed, keeper: updating.keeper });
  }

  /** An update that was cut off (log out, a crash, no power) left its undo record: the version before is put back. */
  async undoCutOffUpdate(appId) {
    const undo = (await this.center.readState()).ociContainers?.[appId]?.updating;
    if (!undo?.quadlet) return false;
    const running = Boolean((await this.inspectOciContainer(appId))?.running);
    // A trial start is ours, not the person's: their container was stopped.
    if (running && undo.trial) await this.stopUnit(appId);
    // Containers don't start at login, so it is only restarted when the half-updated one is running.
    await this.putBack(appId, undo, running && !undo.trial);
    this.center.log.warn(`The update of ${appId} was cut off; the version before was put back`);
    return true;
  }

  /** Called once when App Center starts. */
  async initialize() {
    const active = this.center.activeInstalls ||= new Map();
    for (const [appId, record] of Object.entries((await this.center.readState()).ociContainers || {})) {
      const key = `oci:${appId}`;
      if (!record.updating || active.has(key)) continue;
      active.set(key, "undo");
      try { await this.undoCutOffUpdate(appId); }
      catch (error) { this.center.log.error(`The cut-off update of ${appId} could not be undone yet`, { code: error.code, error: error.message }); }
      finally { active.delete(key); }
    }
  }

  async controlOci(appId, action) {
    if (!['start', 'stop'].includes(action)) throw new Error("Unsupported container action.");
    const state = await this.center.readState();
    if (!state.ociContainers?.[appId]) throw new Error(`Container ${appId} is not installed.`);
    if (state.ociContainers[appId].updating && !this.center.activeInstalls?.has(`oci:${appId}`)) await this.undoCutOffUpdate(appId);
    await this.center.run("systemctl", ["--user", action, this.ociUnitName(appId)], { timeout: 120_000 });
    // systemctl may return before Quadlet/Podman has created or removed the
    // container. Do not report a successful control operation with unknown or
    // contradictory runtime state.
    let runtime = null;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      runtime = await this.inspectOciContainer(appId);
      if (action === "start" ? runtime?.running : !runtime?.running) break;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    if (action === "start" && !runtime?.running) throw new Error(`Container ${appId} did not reach running state.`);
    if (action === "stop" && runtime?.running) throw new Error(`Container ${appId} did not stop.`);
    const record = await this.ociRuntimeRecord(state.ociContainers[appId], runtime);
    this.appServer?.io?.emit("app-center-runtime-state-changed", record);
    return {
      success: true,
      provider: "oci",
      appId,
      action,
      state: runtime || { running: false, status: "stopped" },
      record
    };
  }

  async openOciCli(appId) {
    const state = await this.center.readState();
    const record = state.ociContainers?.[appId];
    if (!record) throw new Error(`Container ${appId} is not installed.`);
    if (!record.cliCommand?.length) throw new Error(`${record.name || appId} does not have an interactive CLI configured.`);
    const runtime = await this.inspectOciContainer(appId);
    if (!runtime?.running) throw new Error(`${record.name || appId} must be running to open its CLI.`);
    const registry = await this.appServer.getService("DesktopAppRegistryService");
    // Typed into the person's own terminal, whose shell reads it.
    const command = ["podman", "exec", "-it", this.ociContainerName(appId), ...record.cliCommand].map(shellQuote).join(" ");
    return registry.launchApp("org.appmage.Terminal", { startupIntent: "new", tab: JSON.stringify({ command }) });
  }

  async getOciLogs(appId, tail = 200) {
    const state = await this.center.readState();
    if (!state.ociContainers?.[appId]) throw new Error(`Container ${appId} is not installed.`);
    const { stdout, stderr } = await this.center.run("journalctl", ["--user", "--unit", this.ociUnitName(appId), "--lines", String(Math.max(1, Math.min(Number(tail) || 200, 2000))), "--no-pager", "--output=short-iso"], { timeout: 30_000 });
    return { appId, logs: `${stdout || ""}${stderr || ""}`, state: await this.inspectOciContainer(appId) };
  }


  run(operation, id, options) {
    if (operation === "install") return this.installOci(id);
    if (operation === "update") return this.updateOci(id, options);
    return this.uninstallOci(id);
  }

  async launch(id) {
    const result = await this.controlOci(id, "start");
    if (!result.record.webUiPort) return result;
    const url = this.webUrl(result.record, result.state);
    if (!url) throw new Error("The container has no available local web endpoint.");
    const registry = await this.appServer.getService("DesktopAppRegistryService");
    const opened = await registry.openUrl(url);
    return { ...result, windowAppId: opened.id || null, windowInstanceId: opened.windowInstanceId || null };
  }
}
