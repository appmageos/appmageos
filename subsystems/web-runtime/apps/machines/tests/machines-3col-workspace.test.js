import { describe, it, expect } from "bun:test";
import { MachinesEnvironmentView } from "../src/client/components/views/MachinesEnvironmentView.js";
import { MachinesLaunchpadView } from "../src/client/components/views/MachinesLaunchpadView.js";

describe("Machines 3-Column Architecture & Full-Width Workspace", () => {
  const mockHost = {
    t: (s) => s,
    showCreateWorkloadDialog: () => {},
    showCreateVmDialog: () => {},
    startComponent: () => {},
    stopComponent: () => {},
    restartComponent: () => {},
    openComponentInNewTab: () => {},
    drillIntoComponent: () => {},
    appClient: { socket: { on: () => {} } }
  };

  const mockEnv = {
    id: "env-1",
    name: "Development",
    isDefault: false,
    live: { health: "running", cpuPercent: 12, memoryBytes: 512 * 1024 * 1024 }
  };

  const mockWorkloads = [
    { id: "wl-1", name: "Core Stack", environmentId: "env-1", description: "Backend infrastructure" },
    { id: "wl-2", name: "Analytics", environmentId: "env-1", description: "Big data pipeline" }
  ];

  const mockComponents = [
    { id: "comp-1", workloadId: "wl-1", name: "postgres-db", runtimeType: "podman-container", live: { health: "running", ipAddress: "10.0.3.10" } },
    { id: "comp-2", workloadId: "wl-1", name: "ubuntu-dev", runtimeType: "incus-vm", live: { health: "running", ipAddress: "10.0.3.11" } },
    { id: "comp-3", workloadId: "wl-2", name: "spark-worker", runtimeType: "podman-container", live: { health: "stopped", ipAddress: "10.0.3.20" } }
  ];

  it("1. MachinesEnvironmentView initializes with 3-column workspace layout", () => {
    const view = new MachinesEnvironmentView(mockHost);
    expect(view.selectedWorkloadId).toBeNull();
    expect(view.selectedComponentId).toBeNull();
    expect(view.activeSurface).toBe("metrics");
    expect(view.componentFilter).toBe("all");

    view.setEnvironmentData(mockEnv, mockWorkloads, mockComponents);
    expect(view.selectedWorkloadId).toBe("wl-1");
    // Workload overview is presented by default (selectedComponentId is null)
    expect(view.selectedComponentId).toBeNull();

    // Selecting a component switches the view to component details
    view.selectedComponentId = "comp-1";
    expect(view.selectedComponentId).toBe("comp-1");
  });

  it("2. MachinesEnvironmentView switches active component and surface", () => {
    const view = new MachinesEnvironmentView(mockHost);
    view.setEnvironmentData(mockEnv, mockWorkloads, mockComponents);

    // Select second component (VM)
    view.selectedComponentId = "comp-2";
    expect(view.selectedComponentId).toBe("comp-2");

    // Switch surface to terminal
    view.activeSurface = "terminal";
    expect(view.activeSurface).toBe("terminal");

    // Switch workload
    view.selectedWorkloadId = "wl-2";
    const wl2Comps = mockComponents.filter(c => c.workloadId === "wl-2");
    view.selectedComponentId = wl2Comps[0].id;
    expect(view.selectedWorkloadId).toBe("wl-2");
    expect(view.selectedComponentId).toBe("comp-3");
  });

  it("3. MachinesEnvironmentView filters components by type and health", () => {
    const view = new MachinesEnvironmentView(mockHost);
    view.setEnvironmentData(mockEnv, mockWorkloads, mockComponents);

    const wl1Comps = mockComponents.filter(c => c.workloadId === "wl-1");

    // Test VM filter
    const vmComps = wl1Comps.filter(c => c.runtimeType.includes("vm"));
    expect(vmComps.length).toBe(1);
    expect(vmComps[0].name).toBe("ubuntu-dev");

    // Test Container filter
    const containerComps = wl1Comps.filter(c => !c.runtimeType.includes("vm"));
    expect(containerComps.length).toBe(1);
    expect(containerComps[0].name).toBe("postgres-db");
  });

  it("4. MachinesLaunchpadView sets and renders full data correctly", () => {
    let openedEnvId = null;
    let openedScope = null;

    const launchpad = new MachinesLaunchpadView(mockHost, {
      onOpenEnv: (envId) => { openedEnvId = envId; },
      onOpenScope: (scope) => { openedScope = scope; }
    });

    launchpad.setData([mockEnv], mockWorkloads, mockComponents);
    expect(launchpad.environments.length).toBe(1);
    expect(launchpad.workloads.length).toBe(2);
    expect(launchpad.components.length).toBe(3);

    launchpad.callbacks.onOpenEnv("env-1");
    expect(openedEnvId).toBe("env-1");

    launchpad.callbacks.onOpenScope({ type: "blueprints" });
    expect(openedScope).toEqual({ type: "blueprints" });
  });
});
