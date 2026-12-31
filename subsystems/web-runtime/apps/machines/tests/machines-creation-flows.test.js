import { test, expect, describe, beforeEach } from "bun:test";
import { OsMachinesApp } from "../src/client/components/OsMachinesApp.js";
import { ComponentSourceSchema, HardwareSpecsSchema } from "../src/server/services/machines/types/MachinesTypes.js";
import { constructMachines } from "./helpers/construct-machines.js";
import { NO_ENGINE } from "./helpers/no-engine.js";

describe("Machines App Creation Flows & Scope Switching Regression Suite", () => {
  let app;
  let mockRpcCalls;

  beforeEach(() => {
    mockRpcCalls = [];
    app = constructMachines({
      t: (k, v) => (typeof v === "object" ? JSON.stringify(v) : k)
    });

    // Mock backend behind the same RPC names; the REAL window methods, domain and command registry run on top of it.
    const db = { environments: [{ id: "env-default", name: "Default", isDefault: true }], workloads: [], components: [], images: [], operations: [] };
    app.rpc = async (method, params) => {
      mockRpcCalls.push({ method, params });
      if (method === "MachinesEnvironmentRpc.list") return db.environments;
      if (method === "MachinesWorkloadRpc.list") return db.workloads;
      if (method === "MachinesComponentRpc.list") return db.components;
      if (method === "MachinesBlueprintRpc.list" || method === "MachinesResourceRpc.list") return [];
      if (method === "MachinesOperationRpc.list") return db.operations;
      if (method === "MachinesImageRpc.list") return { images: db.images, unread: [] };
      if (method === "MachinesEnvironmentRpc.create") {
        const created = { id: "env-test-uuid-1", name: params.name, description: params.description, scope: params.scope || "user" };
        db.environments.push(created);
        return created;
      }
      if (method === "MachinesWorkloadRpc.create") {
        const created = { id: "wl-test-uuid-1", environmentId: params.environmentId, name: params.name, description: params.description };
        db.workloads.push(created);
        return created;
      }
      if (method === "MachinesComponentRpc.create") {
        const created = { id: `comp-test-uuid-${db.components.length + 1}`, ...params, live: { health: "creating" } };
        db.components.push(created);
        return created;
      }
      if (method === "MachinesImageRpc.pull") {
        const op = { id: "op-test-pull-1", type: "pull-image", status: "running" };
        db.operations.push(op);
        return op;
      }
      return null;
    };

    // Setup initial state (what initialize() does, without the DOM shell)
    app.uiController = null;
    app.initializeCapabilities(); app.markCapabilitiesReady();
    app.contentEl = {};
    app.loadState = { status: "ready", errors: {} };
    app.environments = db.environments.slice();
    app.workloads = [];
    app.components = [];
    app._tabs = [
      { id: "tab-1", scope: { type: "environment", id: "env-default" } }
    ];
    app.activeTabId = "tab-1";
  });

  test("1. activeEnvId getter resolves the active environment ID", () => {
    expect(app.activeEnvId).toBe("env-default");

    app._tabs[0].scope = { type: "launchpad", id: null };
    expect(app.activeEnvId).toBe("env-default");

    app._tabs[0].scope = { type: "environment", id: "env-custom" };
    expect(app.activeEnvId).toBe("env-custom");
  });

  test("2. refreshActiveWorkspace() executes safely without throwing", () => {
    let updateTabsCalled = false;
    let renderWorkspaceCalled = false;
    app.updateTabs = () => { updateTabsCalled = true; };
    app.renderCurrentTabWorkspace = () => { renderWorkspaceCalled = true; };

    expect(() => app.refreshActiveWorkspace()).not.toThrow();
    expect(updateTabsCalled).toBe(true);
    expect(renderWorkspaceCalled).toBe(true);
  });

  test("3. createEnvironment creates, lists, returns created env and switches scope", async () => {
    app.updateTabs = () => {};
    app.renderCurrentTabWorkspace = () => {};

    const created = await app.createEnvironment("AI-Sandbox", "Machine Learning Lab");

    expect(created.id).toBe("env-test-uuid-1");
    expect(created.name).toBe("AI-Sandbox");
    expect(app.environments.some(env => env.id === "env-test-uuid-1")).toBe(true);
    expect(app.currentTab.scope).toEqual({ type: "environment", id: "env-test-uuid-1" });
  });

  test("4. createWorkload creates, lists, returns created workload and refreshes workspace", async () => {
    let rendered = false;
    app.updateTabs = () => {};
    app._shellRendered = true;
    app.renderCurrentTabWorkspace = () => { rendered = true; };

    const created = await app.createWorkload("env-default", "WebStack", "Frontend & Backend");

    expect(created.id).toBe("wl-test-uuid-1");
    expect(app.workloads.some(wl => wl.id === "wl-test-uuid-1")).toBe(true);
    expect(rendered).toBe(true);
  });

  test("5. a VM created from the dialog makes its auto-workload and sends schema-valid source/hardware", async () => {
    app.updateTabs = () => {};
    app.renderCurrentTabWorkspace = () => {};

    const created = await app.createComponent({
      name: "dev-box",
      environmentId: "env-default",
      workloadId: "__new__",
      runtimeType: "incus-vm",
      source: { type: "incus-remote", reference: "ubuntu/24.04", alias: "ubuntu/24.04" },
      hardware: { cpu: { cores: 4 }, memory: { sizeString: "8GiB" }, disk: { sizeString: "50GiB" }, gpu: { type: "virgl" } },
      asyncProvisioning: true
    });

    expect(created.name).toBe("dev-box");
    expect(created.workloadId).toBe("wl-test-uuid-1");
    expect(created.autoWorkload).toBe(true);
    const payload = mockRpcCalls.find(call => call.method === "MachinesComponentRpc.create").params;
    expect(payload.runtimeType).toBe("incus-vm");
    expect(payload.workloadId).toBe("wl-test-uuid-1");
    expect(ComponentSourceSchema.safeParse(payload.source).success).toBe(true);
    expect(HardwareSpecsSchema.safeParse(payload.hardware).success).toBe(true);
    expect(payload.hardware.gpu.type).toBe("virgl");
  });

  test("6. container creation maps OCI vs System Container sources correctly", async () => {
    app.updateTabs = () => {};
    app.renderCurrentTabWorkspace = () => {};
    await app.createWorkload("env-default", "Stack", "");

    await app.createComponent({
      name: "redis-cache", environmentId: "env-default", workloadId: "wl-test-uuid-1", runtimeType: "podman-container",
      source: { type: "oci", reference: "docker.io/library/redis:alpine" }
    });
    await app.createComponent({
      name: "alpine-sys", environmentId: "env-default", workloadId: "wl-test-uuid-1", runtimeType: "incus-container",
      source: { type: "incus-remote", reference: "images:alpine/3.24", alias: "alpine/3.24" }
    });

    const [oci, sys] = mockRpcCalls.filter(call => call.method === "MachinesComponentRpc.create").map(call => call.params);
    expect(oci.runtimeType).toBe("podman-container");
    expect(oci.source.type).toBe("oci");
    expect(ComponentSourceSchema.safeParse(oci.source).success).toBe(true);
    expect(sys.runtimeType).toBe("incus-container");
    expect(sys.source.type).toBe("incus-remote");
    expect(ComponentSourceSchema.safeParse(sys.source).success).toBe(true);
  });

  test("7. pullImage maps UI image types to RPC schema and returns the running operation", async () => {
    app.updateTabs = () => {};
    app.renderCurrentTabWorkspace = () => {};

    const result = await app.pullImage({ reference: "docker.io/library/nginx:latest", type: "container", source: "registry" });

    expect(result.reference).toBe("docker.io/library/nginx:latest");
    expect(result.operationId).toBe("op-test-pull-1");
    const pullCall = mockRpcCalls.find(c => c.method === "MachinesImageRpc.pull");
    expect(pullCall.params.type).toBe("oci"); // Mapped from "container" to "oci"
    expect(pullCall.params.reference).toBe("docker.io/library/nginx:latest");
  });

  test("8. TaskRunnerService.createTask preserves task visibility when metadata object is passed", async () => {
    const { default: TaskRunnerService } = await import("../../system-ui-server/src/server/services/TaskRunnerService.js");
    const mockAppServer = {
      io: {
        emit: (evt, data) => {}
      }
    };
    const runner = new TaskRunnerService(mockAppServer);

    // Passing metadata object as 3rd parameter must NOT hide the task
    const task = runner.createTask("machines-provision", "Provisioning VM: test-vm", {
      componentId: "comp-123",
      name: "test-vm"
    });

    expect(task.hidden).toBe(false);
    expect(task.metadata).toBeDefined();
    expect(task.metadata.componentId).toBe("comp-123");

    const listed = runner.listTasks();
    expect(listed.some(t => t.id === task.id)).toBe(true);
  });

  test("9. ComponentManager.createComponent with asyncProvisioning: true returns saved immediately", async () => {
    const { ComponentManager } = await import("../src/server/services/machines/managers/ComponentManager.js");
    const { MachinesMetadataStore } = await import("../src/server/services/machines/storage/MachinesMetadataStore.js");
    const { MachinesStateStore } = await import("../src/server/services/machines/state/MachinesStateStore.js");
    const { MachinesEventBus } = await import("../src/server/services/machines/events/MachinesEventBus.js");
    const os = await import("node:os");
    const path = await import("node:path");

    const tempDir = path.join(os.tmpdir(), `machines-flow-test-${crypto.randomUUID()}`);
    const eventBus = new MachinesEventBus();
    const metadataStore = new MachinesMetadataStore({ baseDir: tempDir, processUid: 1000 });
    const stateStore = new MachinesStateStore(eventBus);

    let createInstanceCalled = false;
    let finishInstancePromise;
    const mockProvider = {
      createInstance: async () => {
        createInstanceCalled = true;
        return new Promise(resolve => {
          finishInstancePromise = resolve;
        });
      }
    };

    const taskRunner = {
      createTask: (type, message, opts) => ({ id: "task-test", type, message, status: "pending", progress: 0 }),
      updateTask: () => {},
      broadcastTasks: () => {}
    };

    const compManager = new ComponentManager({ availability: NO_ENGINE,
      metadataStore,
      stateStore,
      eventBus,
      incusProvider: mockProvider,
      podmanProvider: mockProvider
    });
    compManager.taskRunner = taskRunner;

    const now = new Date().toISOString();
    const envId = crypto.randomUUID();
    const wlId = crypto.randomUUID();
    await metadataStore.saveEnvironment({ id: envId, name: "Test Env", createdAt: now, updatedAt: now }, "user", 1000);
    await metadataStore.saveWorkload({ id: wlId, environmentId: envId, name: "Test Stack", createdAt: now, updatedAt: now }, "user", 1000);

    // Call createComponent with asyncProvisioning: true
    const comp = await compManager.createComponent({
      environmentId: envId,
      workloadId: wlId,
      name: "non-blocking-vm",
      runtimeType: "incus-vm",
      source: { type: "incus-remote", alias: "ubuntu/24.04" },
      asyncProvisioning: true
    }, "user", 1000);

    // Returned immediately before mockProvider finished
    expect(comp).toBeDefined();
    expect(comp.name).toBe("non-blocking-vm");
    expect(createInstanceCalled).toBe(true);
    expect(stateStore.getComponent(comp.id)?.live?.health).toBe("creating");

    // Complete background provisioning
    if (finishInstancePromise) finishInstancePromise();
    await new Promise(r => setTimeout(r, 10));

    expect(stateStore.getComponent(comp.id)?.live?.health).toBe("stopped");
  });
});
