import { writeFile } from "node:fs/promises";
import { BaseService } from "@appmage/app-sdk/server";
import { MachinesMetadataStore } from "./machines/storage/MachinesMetadataStore.js";
import { MachinesEventBus } from "./machines/events/MachinesEventBus.js";
import { MachinesStateStore } from "./machines/state/MachinesStateStore.js";
import { IncusProvider, incusAddress } from "@appmage/app-sdk/compute";
import { BoxManager } from "./machines/boxes/BoxManager.js";
import { PodmanProvider } from "./machines/providers/PodmanProvider.js";
import { EnvironmentManager } from "./machines/managers/EnvironmentManager.js";
import { WorkloadManager } from "./machines/managers/WorkloadManager.js";
import { ComponentManager } from "./machines/managers/ComponentManager.js";
import { ResourceManager } from "./machines/managers/ResourceManager.js";
import { BlueprintManager } from "./machines/managers/BlueprintManager.js";
import { MachineStorage } from "./machines/managers/MachineStorage.js";
import { ImageManager } from "./machines/managers/ImageManager.js";
import { OperationManager } from "./machines/managers/OperationManager.js";
import { ConsoleManager } from "./machines/managers/ConsoleManager.js";
import { MetricsManager } from "./machines/managers/MetricsManager.js";
import { MachinesAuthorization } from "./machines/managers/MachinesAuthorization.js";
import { ComponentCatalog } from "./machines/managers/ComponentCatalog.js";
import { loginStart } from "./machines/types/MachinesTypes.js";

/**
 * MachinesService — Primary Domain Service for Local Compute & Development Environments
 *
 * Registered in system-ui-server. Orchestrates specialized managers and providers.
 * 100% Asynchronous execution with zero event-loop blocking.
 */
export default class MachinesService extends BaseService {
  constructor(appServer, config = {}) {
    super(appServer, config);
    this.name = "MachinesService";
    this.componentCatalog = ComponentCatalog;
    // The runtime directory is emptied at log out, so this file means "since this login".
    this.loginMarker = config.loginMarker || `${process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}`}/appmage-machines-login`;

    // Core Infrastructure
    this.metadataStore = new MachinesMetadataStore(config);
    this.eventBus = new MachinesEventBus();
    this.stateStore = new MachinesStateStore(this.eventBus);
    this.authorization = new MachinesAuthorization(appServer);

    // Providers
    this.incusProvider = new IncusProvider(config.incus || {});
    this.podmanProvider = new PodmanProvider(config.podman || {});

    // Managers
    this.operationManager = new OperationManager({ eventBus: this.eventBus });
    this.storage = new MachineStorage({ incusProvider: this.incusProvider, eventBus: this.eventBus, ...config.storage });
    this.environmentManager = new EnvironmentManager({
      metadataStore: this.metadataStore,
      stateStore: this.stateStore,
      eventBus: this.eventBus
    });
    this.resourceManager = new ResourceManager({
      metadataStore: this.metadataStore,
      stateStore: this.stateStore,
      eventBus: this.eventBus
    });
    this.componentManager = new ComponentManager({
      metadataStore: this.metadataStore,
      stateStore: this.stateStore,
      eventBus: this.eventBus,
      incusProvider: this.incusProvider,
      podmanProvider: this.podmanProvider,
      availability: config.availability,
      storage: this.storage,
      onIncusActivity: () => this.ensureIncusEvents(),
      onPodmanActivity: () => this.ensurePodmanEvents()
    });
    this.workloadManager = new WorkloadManager({
      metadataStore: this.metadataStore,
      stateStore: this.stateStore,
      eventBus: this.eventBus,
      componentManager: this.componentManager
    });
    this.blueprintManager = new BlueprintManager({
      metadataStore: this.metadataStore,
      workloadManager: this.workloadManager,
      componentManager: this.componentManager,
      resourceManager: this.resourceManager,
      eventBus: this.eventBus
    });
    this.imageManager = new ImageManager({
      incusProvider: this.incusProvider,
      podmanProvider: this.podmanProvider,
      storage: this.storage,
      operationManager: this.operationManager,
      eventBus: this.eventBus
    });
    this.consoleManager = new ConsoleManager({ ...config.console, appServer: this.appServer });
    this.metricsManager = new MetricsManager({
      stateStore: this.stateStore,
      eventBus: this.eventBus,
      componentManager: this.componentManager
    });

    this.boxManager = new BoxManager(this);
    this._eventSubscriptions = [];
  }

  async initialize() {
    await this.start();
  }

  /** Names of the machines and Boxes that run now. An engine that isn't there runs nothing; one that doesn't answer is an error. */
  async runningNow() {
    const containers = await this.podmanProvider.listInstancesStrict().catch((error) => { if (error?.code === "ENOENT") return []; throw error; });
    const machines = await this.incusProvider.isDaemonRunning() ? await this.incusProvider.listInstancesStrict() : [];
    return [...containers.filter(({ state }) => !["exited", "created", "stopped", "configured"].includes(String(state).toLowerCase())),
      ...machines.filter(({ status }) => String(status).toLowerCase() !== "stopped")].map(({ name }) => name);
  }

  async destroy() {
    await this.stop();
  }

  /** The catalogue for the dialogs. The AppMageOS image is on no public image server, so it is offered only where it already is. */
  async listCatalog(filter = {}) {
    const items = this.componentCatalog.list(filter);
    if (!items.some(item => item.source?.type === "appmage-artifact")) return items;
    let alias = null;
    try {
      for (const name of ["appmageos", "appmageos-dev"]) if (!alias && await this.incusProvider.hasLocalAlias(name)) alias = name;
    } catch (error) { this.log.debug("The images on this computer could not be read", { error: error.message }); }
    return items.flatMap(item => item.source?.type !== "appmage-artifact" ? [item] : alias ? [{ ...item, source: { ...item.source, reference: alias, alias } }] : []);
  }

  async start() {
    this.log.info("Starting MachinesService domain engine");

    // 0. Resolve TaskRunnerService
    try {
      this.taskRunner = await this.appServer?.getService?.("TaskRunnerService");
      if (this.taskRunner) {
        this.componentManager.taskRunner = this.taskRunner;
        this.imageManager.taskRunner = this.taskRunner;
      }
    } catch (err) {
      this.log.debug(`TaskRunnerService not available: ${err.message}`);
    }

    // 1. Ensure Default Environment exists
    try {
      await this.environmentManager.ensureDefaultEnvironment();
    } catch (err) {
      this.log.warn(`Could not ensure default environment at start: ${err.message}`);
    }

    // 2. Initial Metadata Ingestion
    await this._loadMetadataSnapshot();

    const incusActive = this._hasIncusComponents() || (await this.incusProvider.isDaemonRunning());

    // 3. Initial Reconciliation with Providers
    await Promise.all([this.reconcile({ incus: incusActive }), this.boxManager.restoreHealth()]);

    // 4. Hook Provider Event Streams
    this._attachProviderEvents({ incus: incusActive });

    // 5. Auto-start Components governed by Lifecycle Policy
    this._triggerAutoStart().catch(err => {
      this.log.warn(`Auto-start sequence encountered error: ${err.message}`);
    });

    // 6. Broadcast Machines EventBus to Socket.IO clients
    const unsubBus = this.eventBus.subscribe((event) => {
      if (this.appServer?.io) {
        let category = "operation";
        if (event.type?.startsWith("component.")) category = "component";
        else if (event.type?.startsWith("workload.")) category = "workload";
        else if (event.type?.startsWith("environment.")) category = "environment";
        const payloadData = event.payload?.component || event.payload?.workload || event.payload?.environment || event;
        // `data` keeps its historical meaning (the entity for created/updated events, else the envelope). The identity of the
        // event itself is always present at top level so a consumer never has to guess it from a partial payload.
        this.appServer.io.emit("machines:event", {
          category,
          type: event.type,
          topic: event.type,
          sequence: event.sequence,
          timestamp: event.timestamp,
          environmentId: event.environmentId,
          workloadId: event.workloadId,
          componentId: event.componentId,
          payload: event.payload,
          data: payloadData
        });
      }
    });
    this._eventSubscriptions.push(unsubBus);

    await this.boxManager.startBackupEndpoint().catch(error => this.log.warn("Box backup unavailable", error));
    this.boxManager.scheduleStartup();
    this.log.info("MachinesService initialization complete");
  }

  async stop() {
    this.log.info("Stopping MachinesService");
    await this.boxManager.shutdown();
    for (const unsub of this._eventSubscriptions) {
      try { unsub(); } catch {}
    }
    this._eventSubscriptions = [];
    this._podmanEventsAttached = false;
    this.metricsManager.destroy();
    this.componentManager.destroy();
    this.stateStore.clear();
  }

  async _loadMetadataSnapshot() {
    try {
      const envs = await this.metadataStore.listEnvironments();
      for (const e of envs) this.stateStore.setEnvironmentIntent(e);

      const workloads = await this.metadataStore.listWorkloads();
      for (const w of workloads) this.stateStore.setWorkloadIntent(w);

      const components = await this.metadataStore.listComponents();
      for (const c of components) this.stateStore.setComponentIntent(c);

      const resources = await this.metadataStore.listResources();
      for (const r of resources) this.stateStore.setResourceIntent(r);
    } catch (err) {
      this.log.warn(`Metadata snapshot ingestion notice: ${err.message}`);
    }
  }

  async reconcile(options = {}) {
    this.log.info("Running reconciliation between metadata and runtime providers");

    const shouldReconcileIncus = options.incus !== undefined
      ? options.incus
      : (this._hasIncusComponents() || (await this.incusProvider.isDaemonRunning()));

    // Reconcile Incus
    if (shouldReconcileIncus) {
      try {
        const incusInstances = await this.incusProvider.listInstances();
        await this.componentManager.keepDisks(incusInstances, Array.from(this.stateStore.components.values(), c => c.intent));
        for (const inst of incusInstances || []) {
          const matchingComp = Array.from(this.stateStore.components.values())
            .find(c => c.intent.runtimeName === inst.name);

          // A component whose creation is still in flight is not restamped from the engine listing.
          if (matchingComp && !matchingComp.intent.box && !this.componentManager.isLeased(matchingComp.intent.id)) {
            const status = String(inst.status || "");
            this.stateStore.updateComponentLive(matchingComp.intent.id, {
              health: status === "Running" ? "running" : (status === "Frozen" ? "paused" : "stopped"),
              providerStatus: inst.status,
              pid: inst.state?.pid || null,
              ipv4: incusAddress(inst.state)
            }, "incus");
            this.componentManager.followAddress(matchingComp.intent.id);
          }
        }
      } catch (err) {
        this.log.debug(`Incus reconciliation skipped: ${err.message}`);
      }
    }

    // Reconcile Podman. Its engine starts when it is asked: without a container of Machines nothing asks it.
    if (this._hasPodmanComponents()) try {
      const podmanContainers = await this.podmanProvider.listInstances();
      for (const c of podmanContainers || []) {
        const matchingComp = Array.from(this.stateStore.components.values())
          .find(comp => comp.intent.runtimeName === c.name || comp.intent.id === c.labels?.["io.appmage.component"]);

        if (matchingComp && !matchingComp.intent.box && !this.componentManager.isLeased(matchingComp.intent.id)) {
          const isRunning = c.state === "running";
          this.stateStore.updateComponentLive(matchingComp.intent.id, {
            health: isRunning ? "running" : (c.state === "paused" ? "paused" : "stopped"),
            providerStatus: c.state,
            pid: c.id
          }, "podman");
        }
      }
    } catch (err) {
      this.log.debug(`Podman reconciliation skipped: ${err.message}`);
    }
  }

  _attachProviderEvents(options = {}) {
    const shouldAttachIncus = options.incus !== undefined
      ? options.incus
      : (this._hasIncusComponents() || false);

    if (shouldAttachIncus) {
      this.ensureIncusEvents().catch(() => {});
    }

    if (this._hasPodmanComponents()) this.ensurePodmanEvents().catch(() => {});
  }

  /** Follow Podman's events. The open stream keeps its engine running, so only once Machines has a container there. */
  async ensurePodmanEvents() {
    if (this._podmanEventsAttached) return;
    this._podmanEventsAttached = true;
    try {
      this._eventSubscriptions.push(await this.podmanProvider.subscribeEvents((event) => {
        this.log.debug(`Podman provider event received: ${event.Status}`);
        this.reconcile().catch(() => {});
      }));
    } catch (err) {
      this._podmanEventsAttached = false;
      this.log.debug(`Podman event stream subscription deferred: ${err.message}`);
    }
  }

  async ensureIncusEvents() {
    if (this._incusEventsAttached) return;
    this._incusEventsAttached = true;
    try {
      const unsub = await this.incusProvider.subscribeEvents((event) => {
        this.log.debug(`Incus provider event received: ${event.type}`);
        // Trigger delta reconciliation on instance change
        this.reconcile({ incus: true }).catch(() => {});
      });
      this._eventSubscriptions.push(unsub);
    } catch (err) {
      this._incusEventsAttached = false;
      this.log.debug(`Incus event stream subscription deferred: ${err.message}`);
    }
  }

  /** Boxes are not counted: they have their own watch and use Podman directly. */
  _hasPodmanComponents() {
    return Array.from(this.stateStore.components.values()).some(c => c.intent?.runtimeType === "podman-container" && !c.intent.box);
  }

  _hasIncusComponents() {
    return Array.from(this.stateStore.components.values()).some(
      c => c.intent?.runtimeType === "incus-vm" || c.intent?.runtimeType === "incus-container"
    );
  }

  /** Start what is set to start at login. Once per login: a restart of this service must not start what the person stopped since. */
  async _triggerAutoStart() {
    const environmentOf = comp => this.stateStore.environments.get(comp.intent.environmentId)?.intent;
    const candidates = [...this.stateStore.components.values()]
      .filter(comp => !comp.intent.box)
      .map(comp => ({ comp, plan: loginStart(comp.intent, environmentOf(comp)) }))
      .filter(({ plan }) => plan.start)
      .sort((a, b) => b.plan.priority - a.plan.priority);
    if (candidates.length === 0 || !await this._firstStartOfLogin()) return;

    this.log.info(`Starting ${candidates.length} machine(s) at login`);
    for (const { comp, plan } of candidates) {
      if (plan.delaySeconds) await new Promise(resolve => setTimeout(resolve, plan.delaySeconds * 1000));
      const live = this.stateStore.getComponent(comp.intent.id)?.live;
      if (!live || live.health === "running") continue;
      try {
        await this.componentManager.startComponent(comp.intent.id);
      } catch (error) {
        this.log.warn(`${comp.intent.id} did not start at login`, { code: error.code, error: error.message });
      }
    }
  }

  async _firstStartOfLogin() {
    try {
      await writeFile(this.loginMarker, "", { flag: "wx" });
      return true;
    } catch (error) {
      if (error.code === "EEXIST") return false;
      this.log.warn("The login can't be marked", { code: error.code });
      return true;
    }
  }
}
