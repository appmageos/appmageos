import { AppProvider } from "./AppProvider.js";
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
      ).map(record => ({ ...record, ...(installed.get(record.id) || {}), installed: installed.has(record.id) }));
    } catch (error) {
      this.center.log.warn(`browseOci failed, returning empty list: ${error.message}`);
      return Object.assign([], { _providerError: error.message });
    }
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
        health: value.State?.Health?.Status || null, containerId: value.Id,
        imageDigest: value.ImageDigest || value.Image, endpoints
      };
    } catch { return null; }
  }

  async installed() {
    const state = await this.center.readState();
    const records = Object.values(state.ociContainers || {});
    return Promise.all(records.map(async record => {
      const runtime = await this.inspectOciContainer(record.id);
      return this.ociRuntimeRecord(record, runtime);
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

  async ociRuntimeRecord(record, runtime = null) {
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
      "[Container]", `Image=${record.image}`, `ContainerName=${this.ociContainerName(record.id)}`,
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

  async writeOciQuadlet(record) {
    const target = this.ociQuadletPath(record.id);
    await fs.promises.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    const temporary = `${target}.tmp`;
    await fs.promises.writeFile(temporary, this.renderOciQuadlet(record), { mode: 0o600 });
    await fs.promises.rename(temporary, target);
    await this.reloadOciUnits();
    const { stdout } = await this.center.run("systemctl", ["--user", "show", this.ociUnitName(record.id), "--property=LoadState", "--value"], { timeout: 30_000 });
    if (stdout.trim() !== "loaded") throw new Error(`Quadlet generator did not load ${this.ociUnitName(record.id)}.`);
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
        await this.center.run("podman", ["image", "pull", "--policy", "missing", record.image], { timeout: 15 * 60 * 1000, env: this.ociEnvironment() });
        task.phase = "setup"; task.message = `Registering ${record.name} with systemd…`; taskRunner.updateTask(task, {});
        for (const volume of record.volumes || []) {
          await this.center.run("podman", ["volume", "create", "--ignore", this.ociVolumeName(record.id, volume.name)], { timeout: 30_000, env: this.ociEnvironment() });
        }
        await this.writeOciQuadlet(record);
        const state = await this.center.readState(); state.ociContainers ||= {};
        state.ociContainers[appId] = { ...record, installed: true, installedAt: Date.now() };
        await this.center.writeState(state, "ociContainers", appId);
      } catch (error) {
        await fs.promises.unlink(this.ociQuadletPath(appId)).catch(() => {});
        await this.reloadOciUnits().catch(() => {});
        throw error;
      }
    });
  }

  async uninstallOci(appId) {
    return this.task("uninstall", appId, async () => {
      if (!(await this.center.readState()).ociContainers?.[appId]) throw new Error("Container is not installed");
      await this.center.run("systemctl", ["--user", "stop", this.ociUnitName(appId)], { timeout: 120_000 }).catch(() => {});
      await fs.promises.unlink(this.ociQuadletPath(appId));
      await this.reloadOciUnits();
      await this.center.run("podman", ["container", "rm", "--force", this.ociContainerName(appId)], { timeout: 120_000, env: this.ociEnvironment() }).catch(() => {});
      const state = await this.center.readState();
      if (state.ociContainers) delete state.ociContainers[appId];
      await this.center.writeState(state, "ociContainers", appId);
    });
  }

  async updateOci(appId) {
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
    const repository = await this.center.enabledRepository("oci", "appmage-containers");
    const catalogData = repository ? await this.center.loadManagedCatalog(repository, "oci.json", 5 * 60 * 1000) : null;
    const raw = catalogData?.containers?.find(item => item.id === appId);
    const record = raw ? this.validateOciCatalogRecord(raw, repository) : null;
    if (!record) throw new Error(`Container ${appId} is no longer approved by the curated catalog.`);
    return this.task("update", appId, async (task, taskRunner) => {
      const quadletPath = this.ociQuadletPath(appId);
      const previousQuadlet = await fs.promises.readFile(quadletPath, "utf8");
      let wasRunning = false;
      try {
        wasRunning = Boolean((await this.inspectOciContainer(appId))?.running);
        await this.center.run("podman", ["image", "pull", "--policy", "newer", record.image], { timeout: 15 * 60 * 1000, env: this.ociEnvironment() });
        task.phase = "setup"; task.message = `Updating ${record.name} systemd definition…`; taskRunner.updateTask(task, {});
        await this.writeOciQuadlet(record);
        if (wasRunning) await this.center.run("systemctl", ["--user", "restart", this.ociUnitName(appId)], { timeout: 120_000 });
        state.ociContainers[appId] = { ...record, installed: true, installedAt: installed.installedAt || Date.now(), updatedAt: Date.now() };
        await this.center.writeState(state, "ociContainers", appId);
      } catch (error) {
        await fs.promises.writeFile(quadletPath, previousQuadlet, { mode: 0o600 }).catch(() => {});
        await this.reloadOciUnits().catch(() => {});
        if (wasRunning) await this.center.run("systemctl", ["--user", "restart", this.ociUnitName(appId)], { timeout: 120_000 }).catch(() => {});
        throw error;
      }
    });
  }

  async controlOci(appId, action) {
    if (!['start', 'stop'].includes(action)) throw new Error("Unsupported container action.");
    const state = await this.center.readState();
    if (!state.ociContainers?.[appId]) throw new Error(`Container ${appId} is not installed.`);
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


  run(operation, id) {
    if (operation === "install") return this.installOci(id);
    if (operation === "update") return this.updateOci(id);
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
