import semver from "semver";
import { probeDownloadBytes } from "../TaskRunnerService.js";
import { AppProvider, taskOptions } from "./AppProvider.js";
import { READY, assertReady, waits } from "./AutomaticUpdates.js";

// Taken-over npm packages are usually found and withdrawn within hours, so nothing installs a new version by itself before this.
const SETTLED_MS = 24 * 60 * 60 * 1000;
const REGISTRY = "https://registry.npmjs.org/";
const REGISTRY_HEADERS = { "user-agent": "AppMageOS-AppCenter/1" };

export class CliSource extends AppProvider {
  get services() { return ["org.appmage.Machines::MachinesService"]; }
  collection = "boxTools";
  static definition = { formatName: "Command-line tool", boxTarget: true, id: "cli", name: "Command-line Tools", icon: "terminal", runtimeType: "cli", executable: "podman", fast: true };
  static repository = { provider: "cli", id: "appmage-agentic-cli", name: "AppMage Curated CLI", portalPath: "/public/app-center/catalogs/cli.json", enabled: true, systemDefault: true, managedBy: "osportal", catalogRevision: 2 };

  cliBlockReason(record) {
    return record.package === "@railway/cli" ? "This tool needs an unsupported install script." : null;
  }

  async browse(query = "") {
    const repository = await this.center.enabledRepository("cli", "appmage-agentic-cli");
    if (!repository) return [];
    // See browseOci's comment -- must degrade to [] on failure, never throw.
    try {
      const catalog = await this.center.loadManagedCatalog(repository, "cli.json");
      if (catalog?.schemaVersion !== 1 || !Array.isArray(catalog.tools)) throw new Error("The managed CLI catalog is invalid.");
      const state = await this.center.readState();
      const installed = state.boxTools || {};
      const q = query.trim().toLowerCase();
      return catalog.tools
        .filter(tool => !q || `${tool.id} ${tool.name} ${tool.description}`.toLowerCase().includes(q))
        .map(tool => {
          const reason = this.cliBlockReason(tool);
          return {
            ...tool, provider: "cli", runtimeType: "cli", contentType: "app", repository: repository.id,
            installed: Boolean(installed[tool.id]), installedVersion: installed[tool.id]?.version,
            available: !reason, reason,
            runtimeState: reason ? "unsupported" : "ready", installScope: "user",
            launchable: Boolean(installed[tool.id]), removable: true
          };
        });
    } catch (error) {
      this.center.log.warn(`browseCli failed, returning empty list: ${error.message}`);
      return Object.assign([], { _providerError: error.message });
    }
  }

  async installed() {
    const state = await this.center.readState();
    return Object.values(state.boxTools || {}).map(record => this.center.normalizeCatalogRecord({
      ...record, provider: "cli", runtimeType: "cli", contentType: "app", installed: true,
      available: true, runtimeState: "ready", removable: true, launchable: true
    }));
  }

  validateCliRecord(record) {
    if (!record || !/^[a-z0-9][a-z0-9._-]{1,63}$/i.test(record.id)) throw new Error("Invalid CLI catalog ID.");
    const blocked = this.cliBlockReason(record);
    if (blocked) throw new Error(blocked);
    if (!/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i.test(record.package || "")) throw new Error(`Invalid package name for ${record.id}.`);
    if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(record.version || "")) throw new Error(`${record.id} does not have an exact package version.`);
    if (!/^sha512-[A-Za-z0-9+/]+={0,2}$/.test(record.integrity || "")) throw new Error(`${record.id} does not have a trusted registry integrity value.`);
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(record.command || "")) throw new Error(`Invalid executable name for ${record.id}.`);
    return record;
  }

  async packageMetadata(record) {
    const encoded = encodeURIComponent(record.package);
    const response = await fetch(`${REGISTRY}${encoded}/${encodeURIComponent(record.version)}`, {
      signal: AbortSignal.timeout(30_000), redirect: "error", headers: REGISTRY_HEADERS
    });
    if (!response.ok) throw new Error(`Registry metadata for ${record.package}@${record.version} returned HTTP ${response.status}.`);
    const metadata = await response.json();
    if (metadata.name !== record.package || metadata.version !== record.version || !/^sha512-[A-Za-z0-9+/]+={0,2}$/.test(metadata.dist?.integrity || "") ||
        (record.integrity && metadata.dist.integrity !== record.integrity)) {
      throw new Error(`Registry metadata for ${record.id} does not match the package identity your AppMage Account approved.`);
    }
    return metadata;
  }

  async archive(record, boxes) {
    const root = await this.packageMetadata(record);
    const describe = async metadata => {
      const url = boxes.toolArchive(metadata.dist.tarball);
      const bytes = await probeDownloadBytes(url, "error");
      return { url: boxes.toolArchive(url, bytes), bytes, integrity: metadata.dist.integrity };
    };
    const platformName = record.package + "-linux-x64";
    const optional = Object.entries(root.optionalDependencies || {});
    const standalone = metadata => !Object.keys(metadata.dependencies || {}).length &&
      !Object.keys(metadata.peerDependencies || {}).length;
    // Only replace optional resolution for a closed set of exact, per-platform
    // siblings. The installer rechecks the relationship inside the pinned archive.
    const alias = root.optionalDependencies?.[platformName] === "npm:" + record.package + "@" + record.version + "-linux-x64";
    const variants = standalone(root) && root.optionalDependencies?.[platformName] &&
      optional.every(([name, version]) => {
        const suffix = name.slice(record.package.length + 1);
        return name.startsWith(record.package + "-") && /^(linux|darwin|win32)-(x64|arm64)(-musl)?$/.test(suffix) &&
          version === (alias ? "npm:" + record.package + "@" + record.version + "-" + suffix : record.version);
      });
    const native = variants ? await this.packageMetadata(alias
      ? { package: record.package, version: record.version + "-linux-x64" }
      : { package: platformName, version: record.version }) : null;
    if (native && (!standalone(native) || Object.keys(native.optionalDependencies || {}).length ||
        !native.os?.includes("linux") || !native.cpu?.includes("x64") || (native.libc && !native.libc.includes("glibc")))) {
      throw new Error("Incompatible CLI platform package");
    }
    const [primary, platform] = await Promise.all([describe(root), native && describe(native)]);
    const complete = standalone(root) && (!optional.length || native);
    const downloadBytes = complete && primary.bytes && (!native || platform.bytes)
      ? primary.bytes + (platform?.bytes || 0) : null;
    const unpacked = [root, native].reduce((total, item) => total + (item?.dist.unpackedSize ?? 0), 0);
    if (!Number.isSafeInteger(unpacked) || unpacked < 0) throw new Error("Invalid CLI package size");
    // Keep the archive, unpacked cache and destination in the same peak budget.
    const stagingBytes = (downloadBytes || 0) + 2 * unpacked;
    return { url: boxes.toolArchive(primary.url, downloadBytes), primaryBytes: primary.bytes,
      platform: platform && { ...platform, alias }, downloadBytes, stagingBytes };
  }

  requiresFirstRunNetwork(record) {
    return record.package === "prisma";
  }

  checkDestination(record, network) {
    if (network === false && this.requiresFirstRunNetwork(record)) {
      throw new Error("Prisma downloads its schema engine on first use. Choose a Box with Network on.");
    }
  }

  async installationTarget(tool, boxes, destination) {
    const previous = (await this.center.readState()).boxTools?.[tool.id];
    const target = await boxes.find(destination || previous?.boxId || "ubuntu");
    if (!target && previous) throw new Error("Installed tool's Box is missing");
    if (!target && destination) throw new Error("Box not found. Omit the box argument to preview the default Ubuntu Box. Never substitute a named Box.");
    if (previous && target.id !== previous.boxId) throw new Error("Remove the existing installation before changing Boxes");
    this.checkDestination(tool, target?.box?.network);
    return { previous, target };
  }

  newer(tool, installed) {
    return Boolean(installed && tool.id === installed.id && tool.package === installed.package &&
      tool.command === installed.command && semver.valid(tool.version) && semver.valid(installed.version) &&
      semver.gt(tool.version, installed.version));
  }

  async runCliInstall(record, destination, report, expectedGeneration, automatic) {
    this.validateCliRecord(record);
    const boxes = await this.center.boxes();
    const { previous, target } = await this.installationTarget(record, boxes, destination);
    if (previous && !this.newer(record, previous)) throw new Error("No newer version of this CLI tool");
    if (previous?.generation !== expectedGeneration) throw new Error("CLI installation changed while queued");
    const { url, ...transfer } = await this.archive(record, boxes);
    await boxes.installTool(record, url, target?.id, async target => {
      const state = await this.center.readState();
      state.boxTools ||= {};
      state.boxTools[record.id] = { ...record, ...target, installedAt: new Date().toISOString() };
      await this.center.writeState(state, "boxTools", record.id);
    }, { report, ...transfer, previous, onlyIdle: automatic, checkAccess: box => this.checkDestination(record, box.network) });
  }

  async resolveCliRecord(appId) {
    const record = (await this.browse(appId)).find(item => item.id === appId);
    if (!record) throw new Error(`CLI tool ${appId} is not in the trusted catalog.`);
    return this.validateCliRecord(record);
  }

  async resolveCliInstallation(id) {
    const record = (await this.center.readState()).boxTools?.[id];
    if (!record?.boxId || !record.generation) return null;
    return { boxId: record.boxId, appId: id, name: record.name };
  }

  async cliArguments(id, interactive = false, accountId, expectedBox, cwd) {
    const record = (await this.center.readState()).boxTools?.[id];
    if (!record?.boxId || !record.generation) throw new Error("CLI tool is not installed in a Box");
    if (expectedBox && record.boxId !== expectedBox) throw new Error("Box installation changed");
    return (await this.center.boxes()).toolArgs(record, interactive, accountId, cwd);
  }

  async removeCliProfile(id, accountId) {
    const record = (await this.center.readState()).boxTools?.[id];
    if (record) await (await this.center.boxes()).removeProfile(record, accountId);
  }


  async destinations() {
    const choices = (await (await this.center.boxes()).list())
      .filter(box => !box.pending && ["ubuntu", "arch"].includes(box.profile))
      .map(({ id, name, project }) => ({ id, name, project }));
    const index = choices.findIndex(box => box.name === "ubuntu");
    const preferred = index < 0 ? { id: "" } : choices.splice(index, 1)[0];
    return [{ ...preferred, label: "Default Ubuntu Box" }, ...choices];
  }

  async plan(appId, { destination }) {
    const tool = await this.resolveCliRecord(appId);
    const boxes = await this.center.boxes();
    const { target } = await this.installationTarget(tool, boxes, destination);
    const { downloadBytes, stagingBytes } = await this.archive(tool, boxes);
    const capacity = await boxes.preflightTool(target, stagingBytes);
    return boxes.installationPlan(target, "ubuntu", capacity, downloadBytes);
  }

  /**
   * When this exact version came out: the catalog's date, else the date of its file at the registry. That one is never before
   * the publishing, so it can only make a tool wait longer. The package's own page would say it too, but can be 20 MB.
   */
  async publishedAt(tool) {
    if (tool.publishedAt) return tool.publishedAt;
    try {
      const { dist } = await this.packageMetadata(tool);
      if (!String(dist.tarball).startsWith(REGISTRY)) return null;
      const response = await fetch(dist.tarball, { method: "HEAD", redirect: "error", signal: AbortSignal.timeout(15_000), headers: REGISTRY_HEADERS });
      return response.ok ? response.headers.get("last-modified") : null;
    } catch (error) {
      this.center.log.warn("The age of a command-line tool's version is not known", { app: tool.id, error: error.message });
      return null;
    }
  }

  /** A version whose age nobody tells is treated as new. Whether the tool runs is asked in its Box, before the switch. */
  async automatic(tool) {
    return Date.now() - Date.parse(await this.publishedAt(tool)) >= SETTLED_MS ? READY : waits("too-new");
  }

  async run(operation, appId, { destination, ...options } = {}) {
    const record = (await this.center.readState()).boxTools?.[appId];
    if (operation !== "install" && !record) throw new Error("Tool is not installed");
    if (operation === "install" && record) throw new Error("Tool is already installed");
    // Reject unsupported recipes before admitting work, even for direct RPC calls.
    // Removal must also work when the repository is disabled or unreachable.
    const tool = operation === "uninstall" ? null : await this.resolveCliRecord(appId);
    if (operation === "update" && !this.newer(tool, record)) throw new Error("No newer version of this CLI tool");
    return this.task(operation, appId, async (task, runner) => {
      if (operation === "uninstall") {
        await (await this.center.boxes()).removeTool(record, () => this.center.writeState({}, "boxTools", appId));
      } else {
        const report = this.transferReporter(task, runner, tool.name, operation);
        report("setup");
        if (options.automatic) assertReady(await this.automatic(tool));
        await this.runCliInstall(tool, destination, report, record?.generation, options.automatic);
      }
    }, taskOptions(options));
  }

  async updates() {
    const installed = new Map((await this.installed()).map(tool => [tool.id, tool]));
    if (!installed.size) return [];
    return (await this.currentCatalog()).filter(tool => tool.available && this.newer(tool, installed.get(tool.id))).map(tool => ({
        ...tool, installed: true, updateAvailable: true, installedVersion: installed.get(tool.id).version
      }));
  }

  async launch(appId) {
    const installation = await this.resolveCliInstallation(appId);
    if (!installation) throw new Error("CLI tool is not installed in a Box");
    if (!await (await this.center.boxes()).find(installation.boxId)) throw new Error("Box not found");
    const terminal = await this.appServer.getService("PtySessionService");
    return terminal.openBoxTab(installation.boxId, appId, installation.name);
  }
}
