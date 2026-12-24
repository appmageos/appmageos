import { MachinesCreateBoxDialog } from "./dialogs/MachinesCreateBoxDialog.js";
import { OsAppShellBase, command, state, contractError, escapeHtml } from "@appmage/app-sdk";
import { MachinesHeader } from "./MachinesHeader.js";
import { MachinesStatusStrip } from "./MachinesStatusStrip.js";
import { MachinesEnvironmentView } from "./views/MachinesEnvironmentView.js";
import { MachinesWorkloadView } from "./views/MachinesWorkloadView.js";
import { MachinesBlueprintsView } from "./views/MachinesBlueprintsView.js";
import { MachinesImagesView } from "./views/MachinesImagesView.js";
import { MachinesConsoleView } from "./console/MachinesConsoleView.js";
import { MachinesTerminalView } from "./console/MachinesTerminalView.js";
import { MachinesLogsView } from "./console/MachinesLogsView.js";
import { MachinesMetricsView } from "./console/MachinesMetricsView.js";
import { MachinesLaunchpadView } from "./views/MachinesLaunchpadView.js";
import { MachinesCreateEnvironmentDialog } from "./dialogs/MachinesCreateEnvironmentDialog.js";
import { MachinesCreateVmDialog } from "./dialogs/MachinesCreateVmDialog.js";
import { MachinesCreateContainerDialog } from "./dialogs/MachinesCreateContainerDialog.js";
import { MachinesCreateWorkloadDialog } from "./dialogs/MachinesCreateWorkloadDialog.js";
import { MachinesBlueprintDeployDialog } from "./dialogs/MachinesBlueprintDeployDialog.js";
import { MachinesCreateResourceDialog } from "./dialogs/MachinesCreateResourceDialog.js";
import { MachinesCreateBlueprintDialog } from "./dialogs/MachinesCreateBlueprintDialog.js";
import { MachinesCreateSystemContainerDialog } from "./dialogs/MachinesCreateSystemContainerDialog.js";
import { MachinesPullImageDialog } from "./dialogs/MachinesPullImageDialog.js";
import { machinesStateSchema, machinesInventorySchema, machinesScopeSelectSchema, machinesTabNewSchema, machinesTabSelectSchema, machinesTabCloseSchema, machinesTabRenameSchema, machinesWorkloadOpenSchema, machinesComponentOpenSchema, machinesRefreshSchema, machinesEnvironmentCreateSchema, machinesEnvironmentDeleteSchema, machinesEnvironmentPoliciesUpdateSchema, machinesWorkloadCreateSchema, machinesWorkloadStartSchema, machinesWorkloadStopSchema, machinesWorkloadDeleteSchema, machinesWorkloadBlueprintSaveSchema, machinesComponentCreateSchema, machinesComponentStartSchema, machinesComponentStopSchema, machinesComponentRestartSchema, machinesComponentPauseSchema, machinesComponentUnpauseSchema, machinesComponentResetSchema, machinesComponentDeleteSchema, machinesComponentHardwareUpdateSchema, machinesComponentLogsReadSchema, machinesTerminalInputSendSchema, machinesConsoleAutoscaleSetSchema, machinesConsoleFullscreenSetSchema, machinesConsoleCursorCaptureSetSchema, machinesConsoleHudPinSetSchema, machinesConsoleKeySendSchema, machinesConsoleScreenshotTakeSchema, machinesConsoleReconnectSchema, machinesResourceCreateSchema, machinesResourceDeleteSchema, machinesBlueprintCreateSchema, machinesBlueprintDeploySchema, machinesBlueprintDeleteSchema, machinesImagePullSchema, machinesImageDeleteSchema, machinesOperationCancelSchema } from "../MachinesSchemas.js";
const boxFoldersSchema = { type: "array", maxItems: 32, items: {
  type: "object", properties: { id: { type: "string", maxLength: 240 }, mode: { type: "string", enum: ["ro", "rw"] } },
  required: ["id", "mode"], additionalProperties: false
} };
const USER_SCOPE = "user";
const ROW_LIMIT = 100;
const LOG_LINE_LIMIT = 200;
const LOG_LINE_CHARS = 240;
const LOG_TOTAL_CHARS = 40_000; // keeps the result well inside the contract's 64KiB payload bound
const TAB_LIMIT = 16;
const text = (value, max) => value == null ? "" : String(value).slice(0, max);

/** The collections the app mirrors from the owning Machines services, with the RPC that is authoritative for each. */
const COLLECTIONS = {
  environments: {
    rpc: "MachinesEnvironmentRpc.list",
    params: {
      scope: USER_SCOPE
    }
  },
  workloads: {
    rpc: "MachinesWorkloadRpc.list",
    params: {
      scope: USER_SCOPE
    }
  },
  components: {
    rpc: "MachinesComponentRpc.list",
    params: {
      scope: USER_SCOPE
    }
  },
  blueprints: {
    rpc: "MachinesBlueprintRpc.list",
    params: {
      scope: USER_SCOPE
    }
  },
  resources: {
    rpc: "MachinesResourceRpc.list",
    params: {
      scope: USER_SCOPE
    }
  },
  operations: {
    rpc: "MachinesOperationRpc.list",
    params: undefined
  },
  images: {
    rpc: "MachinesImageRpc.list",
    params: {
      category: "all"
    }
  }
};
const COLLECTION_KINDS = Object.keys(COLLECTIONS);

/** Image rows describe themselves as container|vm|system-container; the owning RPC addresses providers by oci|incus-*. */
const IMAGE_PROVIDER_TYPE = {
  container: "oci",
  oci: "oci",
  vm: "incus-vm",
  "incus-vm": "incus-vm",
  "system-container": "incus-container",
  "incus-container": "incus-container"
};
export const imageProviderType = type => IMAGE_PROVIDER_TYPE[type] || null;
const POLL_MS = 250;
const POLL_TRIES = 6;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Re-read the owning service until a predicate holds (a few short tries), returning the last observation either way. */
async function observe(read, predicate) {
  let value = await read();
  for (let attempt = 1; attempt < POLL_TRIES && !predicate(value); attempt += 1) {
    await sleep(POLL_MS);
    value = await read();
  }
  return value;
}
const healthIs = (...wanted) => component => Boolean(component) && wanted.includes(component.live?.health);
const frozen = component => Boolean(component) && (component.live?.health === "paused" || ["frozen", "paused"].includes(String(component.live?.providerStatus || "").toLowerCase()));

// A human click that lands while another command is settling waits its turn (the contract runs one command at a time).
const HUMAN_COMMAND_WAIT_MS = 15_000;
const EVENT_RELOAD_DELAY_MS = 150;

/**
 * OsMachinesApp — Master Desktop Shell Application Coordinator for Machines V1
 * Inherits from OsAppShellBase. Singleton workspace application.
 */
export class OsMachinesApp extends OsAppShellBase {
  boxInventory = command({
    id: "machines.box.inventory", risk: "read",
    description: "Read private Boxes, their workloads, permissions and installed apps without starting them.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    verify: (_input, result) => ({ passed: Array.isArray(result) && result.every(box =>
      Boolean(box.id && box.workloadId && box.access && Array.isArray(box.apps))) })
  }, function () { return this.rpc("MachinesComponentRpc.listBoxes", { details: true }); });

  boxRecoveries = command({
    id: "machines.box.recoveries", risk: "read",
    description: "Find scanned private Box homes available for a new Box.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    verify: (_input, result) => ({ passed: Array.isArray(result) && result.every(home => Boolean(home.key && home.profile)) })
  }, function () { return this.rpc("MachinesComponentRpc.listBoxRecoveries", {}); });

  boxCreate = command({
    id: "machines.box.create", risk: "local-write",
    description: "Create a Box. Linux and Wine network defaults to on. Default Linux and Wine Boxes share standard folders read/write. Use an empty folders list to disable. A restore key requires a matching profile and no project. Optional project grants every tool read access to the managed project. The task ID confirms admission only.",
    inputSchema: { type: "object", properties: { folders: boxFoldersSchema, network: { type: "string", enum: ["on", "off"] }, profile: { type: "string", enum: ["ubuntu","arch","android","wine"] }, restore: { type: "string", maxLength: 73 }, variant: { type: "string", enum: ["vanilla","gapps"] }, workloadId: { type: "string", maxLength: 36 }, project: { type: "string", maxLength: 64 }, name: { type: "string", maxLength: 48 } }, required: ["profile"], additionalProperties: false },
    verify: (_input, result) => ({ passed: Boolean(result?.taskId) })
  }, function (input) { return this.rpc("MachinesComponentRpc.createBox", input); });

  boxConfigure = command({
    id: "machines.box.configure", risk: "local-write",
    description: "Set windowsVersion with installationId from Box inventory after closing the Windows app, set Android idle suspension, set androidFiles to home to move a stopped older Android Box's saved files into the home folders at its next start, turn sound or the microphone on or off for an Android, Wine or graphical Linux Box, or the camera for an Android, Wine or graphical Linux Box (applies at once, except an Android camera change, which applies at its next start; microphone and camera are off by default), or change Linux or Wine network access, replace shared folders (home-relative IDs, ro or rw) or change Linux display or read-only project access for all apps in a stopped Box. Set clearProject to true to revoke. Verify task admission.",
    inputSchema: { type: "object", properties: { folders: boxFoldersSchema, network: { type: "string", enum: ["on", "off"] }, name: { type: "string", maxLength: 64 }, installationId: { type: "string", maxLength: 36 }, windowsVersion: { type: "string", enum: ["win7", "win10", "win11"] }, display: { type: "string", enum: ["on", "off"] }, lifecycle: { type: "string", enum: ["always", "balanced"] }, androidFiles: { type: "string", enum: ["home"] }, sound: { type: "string", enum: ["on", "off"] }, microphone: { type: "string", enum: ["on", "off"] }, camera: { type: "string", enum: ["on", "off"] }, project: { type: "string", maxLength: 64 }, clearProject: { type: "boolean" } }, required: ["name"], additionalProperties: false },
    verify: (_input, result) => ({ passed: Boolean(result?.taskId) })
  }, function ({ name, folders, network, display, lifecycle, androidFiles, sound, microphone, camera, project, clearProject, installationId, windowsVersion }) {
    if (Boolean(installationId) !== Boolean(windowsVersion)) throw new Error("Choose an installation and a Windows version");
    if ([installationId, folders, network, display, lifecycle, androidFiles, sound, microphone, camera, project, clearProject].filter(Boolean).length !== 1) throw new Error("Choose one Box setting");
    return this.rpc("MachinesComponentRpc.configureBox", { name, ...(installationId ? { installationId, windowsVersion } : network ? { network } : folders ? { folders } : display ? { display } : lifecycle ? { lifecycle } : androidFiles ? { androidFiles } : sound ? { sound } : microphone ? { microphone } : camera ? { camera } : { project: clearProject ? null : project }) });
  });

  boxOpen = command({
    id: "machines.box.open", risk: "local-write",
    description: "Start a Box or open its Terminal or supported desktop. Verify admission by task ID.",
    inputSchema: { type: "object", properties: { name: { type: "string", maxLength: 64 }, target: { type: "string", enum: ["start", "terminal", "desktop"] } }, required: ["name"], additionalProperties: false },
    verify: (_input, result) => ({ passed: Boolean(result?.taskId) })
  }, function ({ name, target = "start" }) {
    const method = { start: "MachinesComponentRpc.startBox", desktop: "MachinesComponentRpc.openBoxDesktop", terminal: "MachinesComponentRpc.enterBox" };
    return this.rpc(method[target], { name });
  });

  boxClose = command({
    id: "machines.box.close", risk: "destructive",
    description: "Stop or permanently delete a Box after confirmation. The returned task ID verifies submission.",
    inputSchema: { type: "object", properties: { name: { type: "string", maxLength: 64 }, remove: { type: "boolean" }, confirm: { type: "boolean" } }, required: ["name","confirm"], additionalProperties: false },
    verify: (_input, result) => ({ passed: Boolean(result?.taskId) })
  }, function ({ name, remove, confirm }) {
    if (!confirm) throw contractError("CONTROL_NOT_ACTIONABLE", "Confirm the Box operation first");
    return this.rpc(remove ? "MachinesComponentRpc.deleteBox" : "MachinesComponentRpc.stopBox", { name });
  });

  machinesState = state({
    id: "machines.state",
    description: "Read whether Machines finished loading (and which collections failed to load), the active scope and tab, every open tab, whether the active component tab's terminal is connected, collection counts and whether a dialog is open.",
    inputSchema: machinesStateSchema,
    subscribe: function (notify) {
      return this.machineSubscribe(notify);
    }
  }, function () {
    return this.machineSnapshot();
  });
  machinesInventory = state({
    id: "machines.inventory",
    description: "List one collection (environments, workloads, components, resources, blueprints, images or operations; at most 100 rows per page) as ids, names and lifecycle state only. Components include health and provider status. Filter workloads/components/resources by environmentId or workloadId.",
    inputSchema: machinesInventorySchema,
    subscribe: function (notify) {
      return this.machineSubscribe(notify);
    }
  }, function (input) {
    return this.machineInventory(input);
  });
  machinesScopeSelect = command({
    id: "machines.scope.select", risk: "local-write",
    description: "Switch the current tab to an environment (by exact id), the Blueprints catalog, the Images catalog or the launchpad. Verified against the active tab's scope.",
    inputSchema: machinesScopeSelectSchema,
    enabled: function () {
      return this.machineReady;
    },
    timeoutMs: 30000,
    verify: function (input) {
      const tab = this.machineSnapshot().activeTab;
      return {
        passed: tab?.scope.type === input.type && (input.type !== "environment" || tab.scope.id === input.id),
        scope: tab?.scope || null
      };
    }
  }, function ({
    type,
    id
  }) {
    const app = this.machineLive();
    if (type === "environment") {
      if (!id) throw contractError("INVALID_COMMAND_INPUT", "An environment scope needs an id");
      this.machineEnvironment(id);
      app.applyScope({
        type,
        id
      });
    } else {
      app.applyScope({
        type,
        id: null
      });
    }
    this.machineNotify();
    return {
      scope: {
        type,
        id: id || null
      }
    };
  });
  machinesTabNew = command({
    id: "machines.tab.new", risk: "local-write",
    description: "Open a new launchpad tab and make it active. Verified by the tab being present and active.",
    inputSchema: machinesTabNewSchema,
    enabled: function () {
      return this.machineReady;
    },
    timeoutMs: 30000,
    verify: function (_input, result) {
      return {
        passed: this.machineSnapshot().activeTab?.id === result.tabId && this.machineHasTab(result.tabId)
      };
    }
  }, function () {
    const app = this.machineLive();
    app.openLaunchpadTab();
    this.machineNotify();
    return {
      tabId: app.activeTabId
    };
  });
  machinesTabSelect = command({
    id: "machines.tab.select", risk: "local-write",
    description: "Make an open tab active by exact tab id (see machines.state). Verified against the active tab id.",
    inputSchema: machinesTabSelectSchema,
    enabled: function () {
      return this.machineReady;
    },
    timeoutMs: 30000,
    verify: function (input) {
      return {
        passed: this.machineSnapshot().activeTab?.id === input.tabId
      };
    }
  }, function ({
    tabId
  }) {
    const app = this.machineLive();
    if (!(app._tabs || []).some(tab => tab.id === tabId)) throw contractError("TARGET_NOT_FOUND", "No tab has that id");
    app.activateTab(tabId);
    this.machineNotify();
    return {
      tabId
    };
  });
  machinesTabClose = command({
    id: "machines.tab.close", risk: "local-write",
    description: "Close an open tab by exact tab id. The last tab cannot be closed. Verified by the tab being gone.",
    inputSchema: machinesTabCloseSchema,
    enabled: function () {
      return this.machineReady;
    },
    timeoutMs: 30000,
    verify: function (input) {
      return {
        passed: !this.machineHasTab(input.tabId)
      };
    }
  }, function ({
    tabId
  }) {
    const app = this.machineLive();
    if (!(app._tabs || []).some(tab => tab.id === tabId)) throw contractError("TARGET_NOT_FOUND", "No tab has that id");
    if (app._tabs.length <= 1) throw contractError("CONTROL_NOT_ACTIONABLE", "The last tab cannot be closed");
    app.removeTab(tabId);
    this.machineNotify();
    return {
      tabId
    };
  });
  machinesTabRename = command({
    id: "machines.tab.rename", risk: "local-write",
    description: "Give an open tab a custom title by exact tab id (an empty title restores the automatic one). Verified against the tab's title in machines.state.",
    inputSchema: machinesTabRenameSchema,
    enabled: function () {
      return this.machineReady;
    },
    timeoutMs: 30000,
    verify: function (input) {
      const tab = (this._tabs || []).find(item => item.id === input.tabId);
      const title = tab?.customTitle ? String(tab.customTitle).slice(0, 64) : null;
      return {
        passed: Boolean(tab) && title === (input.title.trim() || null),
        title
      };
    }
  }, function ({
    tabId,
    title
  }) {
    const app = this.machineLive();
    const tab = (app._tabs || []).find(item => item.id === tabId);
    if (!tab) throw contractError("TARGET_NOT_FOUND", "No tab has that id");
    const trimmed = String(title).trim();
    if (/[\x00-\x1f\x7f]/u.test(trimmed)) throw contractError("INVALID_COMMAND_INPUT", "A printable title is required");
    app.renameTabTitle(tabId, trimmed || null);
    this.machineNotify();
    return {
      tabId,
      title: trimmed || null
    };
  });
  machinesWorkloadOpen = command({
    id: "machines.workload.open", risk: "local-write",
    description: "Open one workload's detail in the current tab (switching to its environment first). Verified against the active tab's workload id.",
    inputSchema: machinesWorkloadOpenSchema,
    enabled: function () {
      return this.machineReady;
    },
    timeoutMs: 30000,
    verify: function (input) {
      return {
        passed: this.machineSnapshot().activeTab?.workloadId === input.id
      };
    }
  }, function ({
    id
  }) {
    const app = this.machineLive();
    const workload = this.machineWorkload(id);
    if (app.currentTab?.scope?.type !== "environment" || app.currentTab.scope.id !== workload.environmentId) app.applyScope({
      type: "environment",
      id: workload.environmentId
    });
    app.showWorkload(id);
    this.machineNotify();
    return {
      id
    };
  });
  machinesComponentOpen = command({
    id: "machines.component.open", risk: "local-write",
    description: "Open one component as overview, display (graphical console), terminal, logs or metrics, in a new tab (default) or by switching the current tab. Verified that the new tab targets that component and view; the console/terminal session itself is owned by the Console and Terminal services.",
    inputSchema: machinesComponentOpenSchema,
    enabled: function () {
      return this.machineReady;
    },
    timeoutMs: 30000,
    verify: function (input) {
      const tab = this.machineSnapshot().activeTab;
      return {
        passed: tab?.componentId === input.id && tab.subView === input.view && this.currentViewInstance?.component?.id === input.id
      };
    }
  }, function ({
    id,
    view,
    target = "new-tab"
  }) {
    const app = this.machineLive();
    const component = this.machineComponent(id);
    if (component.box && view !== "overview") throw contractError("CONTROL_NOT_ACTIONABLE", "Open the Box overview to use its supported actions");
    if (target === "current-tab") app.showComponentSurface(id, view);else app.openComponentTab(component, view);
    this.machineNotify();
    return {
      id,
      view,
      tabId: app.activeTabId
    };
  });
  machinesRefresh = command({
    id: "machines.refresh", risk: "local-write",
    description: "Re-read every collection from the owning Machines services. Verified when no load is still in progress; failed collections stay listed in machines.state.",
    inputSchema: machinesRefreshSchema,
    enabled: function () {
      return this.machineMounted;
    },
    timeoutMs: 30_000,
    verify: function () {
      return {
        passed: this.loadState?.status !== "loading",
        status: this.loadState?.status
      };
    }
  }, async function () {
    if (!this.machineMounted) throw contractError("STALE_TARGET", "The Machines window changed or was closed");
    this.loadState = {
      status: "loading",
      errors: {}
    };
    await this.machineReload();
    return {
      status: this.loadState.status,
      failed: Object.keys(this.loadState.errors)
    };
  });
  machinesEnvironmentCreate = command({
    id: "machines.environment.create", destinations: { description: "none" }, risk: "local-write",
    description: "Create an environment and switch the current tab to it. Verified by reading the environment back from the owning service.",
    inputSchema: machinesEnvironmentCreateSchema,
    enabled: function () {
      return this.machineReady;
    },
    timeoutMs: 30000,
    verify: async function (input, result) {
      const found = await this.machineFetchEnvironment(result.id);
      return {
        passed: Boolean(found) && found.name === input.name.trim(),
        id: result.id
      };
    }
  }, async function ({
    name,
    description = ""
  }) {
    const app = this.machineLive();
    const created = await app.rpc("MachinesEnvironmentRpc.create", {
      name: this.machineRequireText(name, "name"),
      description: text(description, 256),
      scope: USER_SCOPE
    });
    if (!created?.id) throw contractError("OPERATION_FAILED", "The service did not return the created environment");
    await this.machineReload(["environments"]);
    app.openEnvironment(created.id);
    return {
      id: created.id,
      name: text(created.name, 64)
    };
  });
  machinesEnvironmentDelete = command({
    id: "machines.environment.delete", risk: "destructive",
    description: "DESTRUCTIVE: delete one empty, non-default environment by exact id. Refused while it still has workloads, components or resources. Needs confirm:true after the user approves. Verified by the owning service no longer listing it.",
    inputSchema: machinesEnvironmentDeleteSchema,
    enabled: function () {
      return this.machineReady;
    },
    timeoutMs: 30000,
    verify: async function (input) {
      return {
        passed: (await this.machineFetchEnvironment(input.id)) === null
      };
    }
  }, async function (input) {
    const app = this.machineLive();
    this.machineRequireConfirm(input, "Deleting an environment");
    const env = this.machineEnvironment(input.id);
    if (env.isDefault) throw contractError("CONTROL_NOT_ACTIONABLE", "The Default environment cannot be deleted");
    const plan = await app.rpc("MachinesEnvironmentRpc.planDelete", {
      id: input.id,
      scope: USER_SCOPE
    });
    const children = Number(plan?.workloadsCount || 0) + Number(plan?.componentsCount || 0) + Number(plan?.resourcesCount || 0);
    if (children > 0) throw contractError("CONTROL_NOT_ACTIONABLE", `The environment still has ${plan.workloadsCount} workload(s), ${plan.componentsCount} component(s) and ${plan.resourcesCount} resource(s): delete them first`);
    const removed = await app.rpc("MachinesEnvironmentRpc.delete", {
      id: input.id,
      scope: USER_SCOPE
    });
    if (removed === false) throw contractError("OPERATION_FAILED", "The service did not delete the environment");
    await this.machineReload(["environments"]);
    app.afterEntityRemoved?.({
      environmentId: input.id
    });
    return {
      id: input.id
    };
  });
  machinesEnvironmentPoliciesUpdate = command({
    id: "machines.environment.policies.update", risk: "local-write",
    description: "Set an environment's default lifecycle policy and resource quotas. Verified by reading each supplied value back from the owning service.",
    inputSchema: machinesEnvironmentPoliciesUpdateSchema,
    enabled: function () {
      return this.machineReady;
    },
    timeoutMs: 30000,
    verify: async function (input) {
      const env = await this.machineFetchEnvironment(input.id);
      const stored = env?.policies || {};
      const mismatched = [];
      for (const section of ["lifecycle", "quotas"]) for (const [key, value] of Object.entries(input.policies[section] || {})) if (stored[section]?.[key] !== value) mismatched.push(`${section}.${key}`);
      return {
        passed: Boolean(env) && mismatched.length === 0,
        mismatched
      };
    }
  }, async function ({
    id,
    policies
  }) {
    const app = this.machineLive();
    this.machineEnvironment(id);
    await app.rpc("MachinesEnvironmentRpc.updatePolicies", {
      id,
      policies,
      scope: USER_SCOPE
    });
    await this.machineReload(["environments"]);
    return {
      id
    };
  });
  machinesWorkloadCreate = command({
    id: "machines.workload.create", destinations: { description: "none" }, risk: "local-write",
    description: "Create an empty workload in an environment by exact id. Verified by reading it back from the owning service.",
    inputSchema: machinesWorkloadCreateSchema,
    enabled: function () {
      return this.machineReady;
    },
    timeoutMs: 30000,
    verify: async function (input, result) {
      const found = await this.machineFetchWorkload(result.id);
      return {
        passed: Boolean(found) && found.environmentId === input.environmentId && found.name === input.name.trim()
      };
    }
  }, async function ({
    environmentId,
    name,
    description = ""
  }) {
    const app = this.machineLive();
    this.machineEnvironment(environmentId);
    const created = await app.rpc("MachinesWorkloadRpc.create", {
      environmentId,
      name: this.machineRequireText(name, "name"),
      description: text(description, 256),
      scope: USER_SCOPE
    });
    if (!created?.id) throw contractError("OPERATION_FAILED", "The service did not return the created workload");
    await this.machineReload(["workloads"]);
    return {
      id: created.id,
      name: text(created.name, 64),
      environmentId
    };
  });
  machinesWorkloadStart = command({
    id: "machines.workload.start", risk: "local-write",
    description: "Start a workload's components in dependency order. Verified only that every component of that workload reports running; a start that exceeds the deadline continues in the background, so read machines.inventory afterwards.",
    inputSchema: machinesWorkloadStartSchema,
    enabled: function () {
      return this.machineReady;
    },
    timeoutMs: 30000,
    verify: async function (input) {
      return this.verifyMachineWorkload(input, ["running"]);
    }
  }, async function ({
    id
  }) {
    const app = this.machineLive();
    this.machineWorkload(id);
    await app.rpc("MachinesWorkloadRpc.start", {
      id,
      scope: USER_SCOPE
    });
    await this.machineReload(["workloads", "components"]);
    return {
      id,
      components: (app.components || []).filter(item => item.workloadId === id).length
    };
  });
  machinesWorkloadStop = command({
    id: "machines.workload.stop", risk: "local-write",
    description: "Stop a workload's components in reverse dependency order (force kills). Refused while it holds a throwaway component, which stopping would erase. Verified that every component reports stopped.",
    inputSchema: machinesWorkloadStopSchema,
    enabled: function () {
      return this.machineReady;
    },
    timeoutMs: 30000,
    verify: async function (input) {
      return this.verifyMachineWorkload(input, ["stopped"]);
    }
  }, async function ({
    id,
    force = false
  }) {
    const app = this.machineLive();
    this.machineWorkload(id);
    await app.rpc("MachinesWorkloadRpc.stop", {
      id,
      force: force === true,
      scope: USER_SCOPE
    });
    await this.machineReload(["workloads", "components"]);
    return {
      id,
      components: (app.components || []).filter(item => item.workloadId === id).length
    };
  });
  machinesWorkloadDelete = command({
    id: "machines.workload.delete", risk: "destructive",
    description: "DESTRUCTIVE: delete one workload and all its components by exact id. Needs confirm:true after the user approves. Verified by the owning service listing neither the workload nor its components.",
    inputSchema: machinesWorkloadDeleteSchema,
    enabled: function () {
      return this.machineReady;
    },
    timeoutMs: 30000,
    verify: async function (input) {
      return {
        passed: (await this.machineFetchWorkload(input.id)) === null && (await this.machineFetchComponents(input.id)).length === 0
      };
    }
  }, async function (input) {
    const app = this.machineLive();
    this.machineRequireConfirm(input, "Deleting a workload");
    const workload = this.machineWorkload(input.id);
    const removed = await app.rpc("MachinesWorkloadRpc.delete", {
      id: input.id,
      scope: USER_SCOPE
    });
    if (removed === false) throw contractError("OPERATION_FAILED", "The service did not delete the workload");
    await this.machineReload(["workloads", "components", "resources"]);
    app.afterEntityRemoved?.({
      workloadId: input.id
    });
    return {
      id: input.id,
      environmentId: workload.environmentId
    };
  });
  machinesWorkloadBlueprintSave = command({
    id: "machines.workload.blueprint.save", risk: "local-write",
    description: "Save a workload as a reusable blueprint (the name defaults to '<workload>-blueprint') and show the Blueprints catalog. Verified by reading the blueprint back from the owning service.",
    inputSchema: machinesWorkloadBlueprintSaveSchema,
    enabled: function () {
      return this.machineReady;
    },
    timeoutMs: 30000,
    verify: async function (_input, result) {
      return {
        passed: Boolean(await this.machineFetchBlueprint(result.id)),
        id: result.id
      };
    }
  }, async function ({
    id,
    name
  }) {
    const app = this.machineLive();
    const workload = this.machineWorkload(id);
    const blueprintName = name ? this.machineRequireText(name, "blueprint name") : `${workload.name}-blueprint`;
    const blueprint = await app.rpc("MachinesWorkloadRpc.saveAsBlueprint", {
      id,
      blueprintName,
      scope: USER_SCOPE
    });
    if (!blueprint?.id) throw contractError("OPERATION_FAILED", "The service did not return the saved blueprint");
    await this.machineReload(["blueprints"]);
    app.applyScope({
      type: "blueprints",
      id: null
    });
    return {
      id: blueprint.id,
      name: text(blueprint.metadata?.name, 64),
      workloadId: id
    };
  });
  machinesComponentCreate = command({
    id: "machines.component.create", risk: "local-write", paths: { "source.isoPath": "read", "devices[].path": "none", "devices[].containerPath": "none" },
    description: "Create a VM, system container or application container component. Omit workloadId to create it in a new '<name>-stack' workload (removed again if creation fails). Leave ephemeral out, so the VM keeps its disk: ephemeral:true makes a throwaway one, deleted with its disk when it stops or this computer restarts, only when the user asked for that. Provisioning continues in the background: verified only that the component record exists and is not in error; read its health from machines.inventory.",
    inputSchema: machinesComponentCreateSchema,
    enabled: function () {
      return this.machineReady;
    },
    timeoutMs: 30000,
    verify: async function (input, result) {
      const found = await this.machineFetchComponent(result.id);
      return {
        passed: Boolean(found) && found.name === input.name.trim() && found.runtimeType === input.runtimeType && found.live?.health !== "error",
        health: found?.live?.health || "missing"
      };
    }
  }, async function (input) {
    const app = this.machineLive();
    const name = this.machineRequireText(input.name, "component name");
    this.machineEnvironment(input.environmentId);
    let workloadId = input.workloadId;
    let autoWorkloadId = null;
    if (workloadId) {
      const workload = this.machineWorkload(workloadId);
      if (workload.environmentId !== input.environmentId) throw contractError("INVALID_COMMAND_INPUT", "The workload belongs to a different environment");
    } else {
      const created = await app.rpc("MachinesWorkloadRpc.create", {
        environmentId: input.environmentId,
        name: `${name}-stack`.slice(0, 64),
        description: "Auto-created workload",
        scope: USER_SCOPE
      });
      if (!created?.id) throw contractError("OPERATION_FAILED", "The service did not return the created workload");
      workloadId = autoWorkloadId = created.id;
    }
    const {
      workloadId: _ignored,
      environment,
      ...rest
    } = input;
    const spec = {
      ...rest,
      name,
      workloadId,
      asyncProvisioning: true,
      scope: USER_SCOPE
    };
    if (Array.isArray(environment)) spec.environmentVariables = Object.fromEntries(environment.map(item => [item.name, item.value]));
    try {
      const component = await app.rpc("MachinesComponentRpc.create", spec);
      if (!component?.id) throw contractError("OPERATION_FAILED", "The service did not return the created component");
      await this.machineReload(["workloads", "components"]);
      return {
        id: component.id,
        name: text(component.name, 64),
        workloadId,
        autoWorkload: autoWorkloadId !== null,
        health: text(component.live?.health || "creating", 24)
      };
    } catch (error) {
      if (autoWorkloadId) await app.rpc("MachinesWorkloadRpc.delete", {
        id: autoWorkloadId,
        scope: USER_SCOPE
      }).catch(() => {});
      await this.machineReload(["workloads", "components"]).catch(() => {});
      throw error;
    }
  });
  machinesComponentStart = command({
    id: "machines.component.start", risk: "local-write",
    description: "Start one component by exact id. Verified by the owning service reporting it running.",
    inputSchema: machinesComponentStartSchema,
    enabled: function () {
      return this.machineReady;
    },
    timeoutMs: 30000,
    verify: async function (input) {
      return this.verifyMachineComponent(input, ["running"]);
    }
  }, function (input) {
    return this.machineLifecycle("start", input);
  });
  machinesComponentStop = command({
    id: "machines.component.stop", risk: "local-write",
    description: "Stop one component by exact id (force kills). Its disk is kept. A throwaway one (throwaway:true in machines.inventory) is refused, because stopping would erase it: delete it instead, after the user approves. Verified by the owning service reporting it stopped.",
    inputSchema: machinesComponentStopSchema,
    enabled: function () {
      return this.machineReady;
    },
    timeoutMs: 30000,
    verify: async function (input) {
      return this.verifyMachineComponent(input, ["stopped"]);
    }
  }, function (input) {
    return this.machineLifecycle("stop", input);
  });
  machinesComponentRestart = command({
    id: "machines.component.restart", risk: "local-write",
    description: "Restart one component by exact id. Verified by the owning service reporting it running.",
    inputSchema: machinesComponentRestartSchema,
    enabled: function () {
      return this.machineReady;
    },
    timeoutMs: 30000,
    verify: async function (input) {
      return this.verifyMachineComponent(input, ["running"]);
    }
  }, function (input) {
    return this.machineLifecycle("restart", input);
  });
  machinesComponentPause = command({
    id: "machines.component.pause", risk: "local-write",
    description: "Freeze one running component by exact id. Verified by the owning service reporting it paused/frozen.",
    inputSchema: machinesComponentPauseSchema,
    enabled: function () {
      return this.machineReady;
    },
    timeoutMs: 30000,
    verify: async function (input) {
      const component = await observe(() => this.machineFetchComponent(input.id), frozen);
      return {
        passed: frozen(component),
        health: component?.live?.health || "missing",
        providerStatus: component?.live?.providerStatus || null
      };
    }
  }, function (input) {
    return this.machineLifecycle("pause", input);
  });
  machinesComponentUnpause = command({
    id: "machines.component.unpause", risk: "local-write",
    description: "Resume one frozen component by exact id. Verified by the owning service reporting it running.",
    inputSchema: machinesComponentUnpauseSchema,
    enabled: function () {
      return this.machineReady;
    },
    timeoutMs: 30000,
    verify: async function (input) {
      return this.verifyMachineComponent(input, ["running"]);
    }
  }, function (input) {
    return this.machineLifecycle("unpause", input);
  });
  machinesComponentReset = command({
    id: "machines.component.reset", risk: "destructive",
    description: "DESTRUCTIVE: make a throwaway component again from its image, deleting everything in it, then run it. A component that keeps its disk is refused. Needs confirm:true after the user approves. Verified by the owning service reporting it running.",
    inputSchema: machinesComponentResetSchema,
    enabled: function () {
      return this.machineReady;
    },
    timeoutMs: 30000,
    verify: async function (input) {
      return this.verifyMachineComponent(input, ["running"]);
    }
  }, async function (input) {
    this.machineRequireConfirm(input, "Resetting a component to its clean baseline");
    return this.machineLifecycle("reset", input);
  });
  machinesComponentDelete = command({
    id: "machines.component.delete", risk: "destructive",
    description: "DESTRUCTIVE: delete one component and its engine instance by exact id. Needs confirm:true after the user approves. Verified by the owning service no longer listing it.",
    inputSchema: machinesComponentDeleteSchema,
    enabled: function () {
      return this.machineReady;
    },
    timeoutMs: 30000,
    verify: async function (input) {
      return {
        passed: (await this.machineFetchComponent(input.id)) === null
      };
    }
  }, async function (input) {
    const app = this.machineLive();
    this.machineRequireConfirm(input, "Deleting a component");
    const component = this.machineComponent(input.id);
    const removed = await app.rpc("MachinesComponentRpc.delete", {
      id: input.id,
      scope: USER_SCOPE
    });
    if (removed === false) throw contractError("OPERATION_FAILED", "The service did not delete the component");
    await this.machineReload(["components", "workloads", "resources"]);
    app.afterEntityRemoved?.({
      componentId: input.id
    });
    return {
      id: input.id,
      workloadId: component.workloadId
    };
  });
  machinesComponentHardwareUpdate = command({
    id: "machines.component.hardware.update", risk: "local-write",
    description: "Set a component's CPU cores and/or memory (MiB). Verified by reading the stored hardware back from the owning service; the result's applied flag is the engine's own answer (false means the instance limits did not change).",
    inputSchema: machinesComponentHardwareUpdateSchema,
    enabled: function () {
      return this.machineReady;
    },
    timeoutMs: 30000,
    verify: async function (input) {
      const found = await this.machineFetchComponent(input.id);
      const cores = found?.hardware?.cpu?.cores;
      const bytes = found?.hardware?.memory?.sizeBytes;
      return {
        passed: Boolean(found) && (input.cpuCores === undefined || cores === input.cpuCores) && (input.memoryMb === undefined || bytes === input.memoryMb * 1024 * 1024),
        cores,
        memoryBytes: bytes
      };
    }
  }, async function ({
    id,
    cpuCores,
    memoryMb
  }) {
    const app = this.machineLive();
    this.machineComponent(id);
    const hardware = {};
    if (cpuCores !== undefined) hardware.cpu = {
      cores: cpuCores
    };
    if (memoryMb !== undefined) hardware.memory = {
      sizeBytes: memoryMb * 1024 * 1024,
      sizeString: `${memoryMb}MiB`
    };
    if (!Object.keys(hardware).length) throw contractError("INVALID_COMMAND_INPUT", "Give cpuCores and/or memoryMb");
    const updated = await app.rpc("MachinesComponentRpc.updateHardware", {
      id,
      hardware,
      scope: USER_SCOPE
    });
    await this.machineReload(["components"]);
    // `applied` is the engine's own answer: false means the stored intent changed but the instance limits did not.
    return {
      id,
      cpuCores: cpuCores ?? null,
      memoryMb: memoryMb ?? null,
      applied: updated?.providerApplied !== false,
      ...(updated?.providerError ? {
        engineError: text(updated.providerError, 200)
      } : {})
    };
  });
  machinesComponentLogsRead = command({
    id: "machines.component.logs.read", risk: "read",
    description: "Read the most recent lines (at most 200 lines, 240 characters each, 40,000 characters in total; oldest lines are dropped first) of one component's logs. Logs can contain private data: summarize, never forward them. A read-only query with no mutation to verify.",
    inputSchema: machinesComponentLogsReadSchema,
    enabled: function () {
      return this.machineReady;
    },
    timeoutMs: 30000
  }, async function ({
    id,
    tail = 50
  }) {
    const app = this.machineLive();
    this.machineComponent(id);
    const raw = await app.rpc("MachinesComponentRpc.getLogs", {
      id,
      tail: Math.min(tail, LOG_LINE_LIMIT),
      scope: USER_SCOPE
    });
    const all = String(typeof raw === "string" ? raw : raw?.logs ?? raw?.text ?? "").split(/\r?\n/u).filter(Boolean).slice(-Math.min(tail, LOG_LINE_LIMIT));
    const lines = [];
    let budget = LOG_TOTAL_CHARS;
    for (let index = all.length - 1; index >= 0; index -= 1) {
      // newest first, so the budget drops the oldest lines
      const line = text(all[index], LOG_LINE_CHARS);
      if (line.length > budget) break;
      budget -= line.length;
      lines.unshift(line);
    }
    return {
      id,
      lines,
      count: lines.length,
      truncated: lines.length < all.length
    };
  });
  machinesTerminalInputSend = command({
    id: "machines.terminal.input.send", risk: "outward", runsCode: true,
    description: "RUNS TEXT IN A COMPONENT'S SHELL AS THE USER (arbitrary execution inside that instance): send printable text, optionally followed by Enter, to the terminal already open for a running component (open it with machines.component.open view terminal and wait for terminal.connected in machines.state). Needs confirm:true after the user approves; at most 1024 characters, no control characters. Output is never returned and admission is not success: the result only says the terminal accepted the bytes.",
    inputSchema: machinesTerminalInputSendSchema,
    enabled: function () {
      return this.machineReady;
    },
    timeoutMs: 20_000,
    verify: async function (_input, result) {
      return {
        passed: result.accepted === true && (await this.machineFetchTerminalSessions()).some(item => item.id === result.sessionId),
        completion: "not-observed"
      };
    }
  }, async function (input) {
    const app = this.machineLive();
    this.machineRequireConfirm(input, "Running text in a component's shell");
    const component = this.machineComponent(input.id);
    if (this.machineHealthOf(component) !== "running") throw contractError("CONTROL_NOT_ACTIONABLE", "The component is not running");
    const text = String(input.text);
    if (!text.length || /[\x00-\x1f\x7f]/u.test(text)) throw contractError("INVALID_COMMAND_INPUT", "Printable text without control characters is required");
    const sessionId = app.terminalSessionFor?.(input.id);
    if (!sessionId) throw contractError("CONTROL_NOT_ACTIONABLE", "Open the component's terminal first (machines.component.open with view terminal) and wait until it is connected");
    const accepted = await app.rpc("TerminalRpc.writeInput", {
      sessionId,
      data: input.enter === false ? text : `${text}\r`
    });
    if (accepted?.accepted !== true) throw contractError("OPERATION_FAILED", "The terminal did not accept the input");
    return {
      id: input.id,
      sessionId,
      accepted: true,
      bytes: Number(accepted.bytes) || 0
    };
  });
  machinesConsoleAutoscaleSet = command({
    id: "machines.console.autoscale.set", risk: "local-write",
    description: "Turn the display's auto-scale on or off for a running VM whose display tab is open. Verified by reading the viewer's own status back.",
    inputSchema: machinesConsoleAutoscaleSetSchema,
    enabled: function () {
      return this.machineReady;
    },
    timeoutMs: 30000,
    verify: async function (input) {
      const status = await this.machineFetchViewerStatus(input.id);
      return {
        passed: status.autoScale === input.enabled,
        autoScale: status.autoScale ?? null
      };
    }
  }, async function ({
    id,
    enabled
  }) {
    const {
      app,
      sessionId
    } = await this.machineConsoleSession(id);
    await app.rpc("MachinesConsoleRpc.setAutoscale", {
      sessionId,
      enabled
    });
    return {
      id,
      enabled
    };
  });
  machinesConsoleFullscreenSet = command({
    id: "machines.console.fullscreen.set", risk: "local-write",
    description: "Ask the display window to enter or leave fullscreen. Verified only when the window system reports the fullscreen state (the requested flag is not accepted as proof); a compositor that refuses leaves this unverified.",
    inputSchema: machinesConsoleFullscreenSetSchema,
    enabled: function () {
      return this.machineReady;
    },
    timeoutMs: 30000,
    verify: async function (input) {
      // Only a positively observed window state counts: an absent field is unknown, and "not fullscreen" needs the window state seen.
      const settled = value => value.windowStateSeen === true && value.fullscreenConfirmed === input.enabled;
      const status = await observe(() => this.machineFetchViewerStatus(input.id), settled);
      return {
        passed: settled(status),
        confirmed: status.fullscreenConfirmed ?? null,
        windowStateSeen: status.windowStateSeen ?? null,
        requested: status.fullscreenRequested ?? null
      };
    }
  }, async function ({
    id,
    enabled
  }) {
    const {
      app,
      sessionId
    } = await this.machineConsoleSession(id);
    await app.rpc("MachinesConsoleRpc.setFullscreen", {
      sessionId,
      enabled
    });
    return {
      id,
      enabled
    };
  });
  machinesConsoleCursorCaptureSet = command({
    id: "machines.console.cursor-capture.set", risk: "local-write",
    description: "Capture (grab) or release the VM display's keyboard and mouse in the native viewer. Verified only by the viewer's own SPICE grab state read back from its status, never by the request: capture needs both the mouse and the keyboard grab confirmed, release needs both released, and anything SPICE does not confirm (capture may need the window focused or a click) is VERIFICATION_FAILED.",
    inputSchema: machinesConsoleCursorCaptureSetSchema,
    enabled: function () {
      return this.machineReady;
    },
    timeoutMs: 30000,
    verify: async function (input) {
      // Capture needs SPICE to confirm BOTH devices; release needs both confirmed released. One device is not enough.
      // Strict observed booleans: a missing (null) field is unknown and can never satisfy capture or release.
      const settled = value => value.mouseGrabbed === input.captured && value.keyboardGrabbed === input.captured;
      const status = await observe(() => this.machineFetchViewerStatus(input.id), settled);
      return {
        passed: settled(status),
        grabActive: status.grabActive ?? null,
        mouseGrabbed: status.mouseGrabbed ?? null,
        keyboardGrabbed: status.keyboardGrabbed ?? null
      };
    }
  }, async function ({
    id,
    captured
  }) {
    const {
      app,
      sessionId
    } = await this.machineConsoleSession(id);
    if (captured) {
      const reply = await app.rpc("MachinesConsoleRpc.grab", {
        sessionId
      });
      if (reply?.status !== "ok") throw contractError("OPERATION_FAILED", text(reply?.message || "The viewer rejected the grab", 160));
      return {
        id,
        captured: true,
        wasActive: null
      };
    }
    const reply = await app.rpc("MachinesConsoleRpc.ungrab", {
      sessionId
    });
    return {
      id,
      captured: false,
      wasActive: reply?.was_active === true
    };
  });
  machinesConsoleHudPinSet = command({
    id: "machines.console.hud-pin.set", risk: "local-write",
    description: "Pin or unpin the display's HUD (the capability bar stays visible in fullscreen). A presentation state of this window, not a native window pin. Verified by reading the view, the capability bar and the rendered pin button back.",
    inputSchema: machinesConsoleHudPinSetSchema,
    enabled: function () {
      return this.machineReady;
    },
    timeoutMs: 10_000,
    verify: function (input) {
      const hud = this.machineConsoleHudState(input.id);
      return {
        passed: Boolean(hud) && hud.view === input.pinned && hud.bar === input.pinned && (hud.button === null || hud.button === input.pinned),
        hud
      };
    }
  }, function ({
    id,
    pinned
  }) {
    const app = this.machineLive();
    this.machineComponent(id);
    const view = app.currentViewInstance;
    if (!view || view.component?.id !== id || !("isPinned" in view) || typeof view.updateCapabilityBar !== "function") {
      throw contractError("CONTROL_NOT_ACTIONABLE", "Open the component's display first (machines.component.open with view display)");
    }
    view.isPinned = pinned;
    view.updateCapabilityBar();
    this.machineNotify();
    return {
      id,
      pinned
    };
  });
  machinesConsoleKeySend = command({
    id: "machines.console.key.send", risk: "outward",
    description: "Send a named key combination to the VM display. Verified only that the viewer queued it on the SPICE inputs channel (its queued counter rose and it names this combination); that the guest acted on it is NOT observable.",
    inputSchema: machinesConsoleKeySendSchema,
    enabled: function () {
      return this.machineReady;
    },
    timeoutMs: 30000,
    verify: async function (input, result) {
      const status = await this.machineFetchViewerStatus(input.id);
      return {
        passed: status.combosQueued !== null && status.combosQueued > result.before && status.lastCombo === input.combo,
        completion: "not-observed",
        queued: status.combosQueued ?? null
      };
    }
  }, async function ({
    id,
    combo
  }) {
    const {
      app,
      sessionId
    } = await this.machineConsoleSession(id);
    const before = (await this.machineFetchViewerStatus(id)).combosQueued;
    if (before === null) throw contractError("OPERATION_FAILED", "The viewer does not report its queued key counter, so a key combination could not be verified");
    const reply = await app.rpc("MachinesConsoleRpc.sendKeyCombo", {
      sessionId,
      combo
    });
    if (reply?.status !== "ok") throw contractError("OPERATION_FAILED", text(reply?.message || "The viewer rejected the key combination", 160));
    return {
      id,
      combo,
      queued: true,
      before
    };
  });
  machinesConsoleScreenshotTake = command({
    id: "machines.console.screenshot.take", risk: "local-write",
    description: "Capture a PNG of the VM display into the per-user screenshot directory (the name is chosen by the service). Verified by the service reading the file back: a regular file owned by the user with a PNG header and the reported size. The image content is never returned.",
    inputSchema: machinesConsoleScreenshotTakeSchema,
    enabled: function () {
      return this.machineReady;
    },
    timeoutMs: 30000,
    verify: function (_input, result) {
      return {
        passed: result.verified === true && result.bytes > 0 && result.width > 0 && result.height > 0,
        width: result.width,
        height: result.height
      };
    }
  }, async function ({
    id
  }) {
    const {
      app,
      sessionId
    } = await this.machineConsoleSession(id);
    const shot = await app.rpc("MachinesConsoleRpc.takeScreenshot", {
      sessionId
    });
    if (shot?.verified !== true) throw contractError("OPERATION_FAILED", "The screenshot was not verified");
    return {
      id,
      name: text(shot.name, 96),
      bytes: shot.bytes,
      width: shot.width,
      height: shot.height,
      verified: true
    };
  });
  machinesConsoleReconnect = command({
    id: "machines.console.reconnect", risk: "local-write",
    description: "Reconnect the VM display of the open display tab. Verified by the viewer reporting a connected, active display.",
    inputSchema: machinesConsoleReconnectSchema,
    enabled: function () {
      return this.machineReady;
    },
    timeoutMs: 30000,
    verify: async function (input) {
      const status = await observe(() => this.machineFetchViewerStatus(input.id), value => value.connected === true && value.displayActive === true);
      return {
        passed: status.connected === true && status.displayActive === true,
        connected: status.connected ?? null,
        displayActive: status.displayActive ?? null
      };
    }
  }, async function ({
    id
  }) {
    const app = this.machineLive();
    this.machineComponent(id);
    const view = app.currentViewInstance;
    if (!view || view.component?.id !== id || typeof view.connect !== "function") throw contractError("CONTROL_NOT_ACTIONABLE", "Open the component's display first (machines.component.open with view display)");
    await view.connect();
    return {
      id
    };
  });
  machinesResourceCreate = command({
    id: "machines.resource.create", risk: "local-write", paths: { "config.hostPath": "write-tree", "config.containerPath": "none" },
    description: "Create a shared volume, mount or network resource in an environment (optionally owned by one workload). Verified by reading it back from the owning service.",
    inputSchema: machinesResourceCreateSchema,
    enabled: function () {
      return this.machineReady;
    },
    timeoutMs: 30000,
    verify: async function (input, result) {
      const found = await this.machineFetchResource(result.id);
      return {
        passed: Boolean(found) && found.type === input.type && found.environmentId === input.environmentId
      };
    }
  }, async function (input) {
    const app = this.machineLive();
    this.machineEnvironment(input.environmentId);
    if (input.workloadId) this.machineWorkload(input.workloadId);
    const created = await app.rpc("MachinesResourceRpc.create", {
      environmentId: input.environmentId,
      ...(input.workloadId ? {
        workloadId: input.workloadId
      } : {}),
      name: this.machineRequireText(input.name, "name"),
      type: input.type,
      config: input.config || {},
      scope: USER_SCOPE
    });
    if (!created?.id) throw contractError("OPERATION_FAILED", "The service did not return the created resource");
    await this.machineReload(["resources"]);
    return {
      id: created.id,
      name: text(created.name, 64),
      type: text(created.type, 24)
    };
  });
  machinesResourceDelete = command({
    id: "machines.resource.delete", risk: "destructive",
    description: "DESTRUCTIVE: delete one non-external resource by exact id. Needs confirm:true after the user approves. Verified by the owning service no longer listing it.",
    inputSchema: machinesResourceDeleteSchema,
    enabled: function () {
      return this.machineReady;
    },
    timeoutMs: 30000,
    verify: async function (input) {
      return {
        passed: (await this.machineFetchResource(input.id)) === null
      };
    }
  }, async function (input) {
    const app = this.machineLive();
    this.machineRequireConfirm(input, "Deleting a resource");
    this.machineResource(input.id);
    const removed = await app.rpc("MachinesResourceRpc.delete", {
      id: input.id,
      scope: USER_SCOPE
    });
    if (removed === false) throw contractError("OPERATION_FAILED", "The service refused to delete the resource (external resources are never deleted automatically)");
    await this.machineReload(["resources"]);
    return {
      id: input.id
    };
  });
  machinesBlueprintCreate = command({
    id: "machines.blueprint.create", risk: "local-write",
    description: "Save a new blueprint made of named components. Verified by reading it back from the owning service.",
    inputSchema: machinesBlueprintCreateSchema,
    enabled: function () {
      return this.machineReady;
    },
    timeoutMs: 30000,
    verify: async function (_input, result) {
      return {
        passed: Boolean(await this.machineFetchBlueprint(result.id)),
        id: result.id
      };
    }
  }, async function ({
    blueprint
  }) {
    const app = this.machineLive();
    const saved = await app.rpc("MachinesBlueprintRpc.save", {
      blueprint,
      scope: USER_SCOPE
    });
    if (!saved?.id) throw contractError("OPERATION_FAILED", "The service did not return the saved blueprint");
    await this.machineReload(["blueprints"]);
    return {
      id: saved.id,
      name: text(saved.metadata?.name, 64)
    };
  });
  machinesBlueprintDeploy = command({
    id: "machines.blueprint.deploy", risk: "outward",
    description: "Apply a blueprint into an environment, creating a workload with its components and resources, then show the environment. Verified by the new workload existing and recording that blueprint.",
    inputSchema: machinesBlueprintDeploySchema,
    enabled: function () {
      return this.machineReady;
    },
    timeoutMs: 30000,
    verify: async function (input, result) {
      const found = result.workloadId ? await this.machineFetchWorkload(result.workloadId) : null;
      return {
        passed: Boolean(found) && found.blueprintId === input.blueprintId && found.environmentId === input.environmentId,
        workloadId: result.workloadId
      };
    }
  }, async function ({
    blueprintId,
    environmentId
  }) {
    const app = this.machineLive();
    this.machineBlueprint(blueprintId);
    this.machineEnvironment(environmentId);
    const workload = await app.rpc("MachinesBlueprintRpc.apply", {
      blueprintId,
      environmentId,
      scope: USER_SCOPE
    });
    await this.machineReload(["workloads", "components", "resources"]);
    app.openEnvironment(environmentId);
    return {
      workloadId: text(workload?.id, 64),
      environmentId
    };
  });
  machinesBlueprintDelete = command({
    id: "machines.blueprint.delete", risk: "destructive",
    description: "DESTRUCTIVE: delete one blueprint by exact id. Needs confirm:true after the user approves. Verified by the owning service no longer listing it.",
    inputSchema: machinesBlueprintDeleteSchema,
    enabled: function () {
      return this.machineReady;
    },
    timeoutMs: 30000,
    verify: async function (input) {
      return {
        passed: (await this.machineFetchBlueprint(input.id)) === null
      };
    }
  }, async function (input) {
    const app = this.machineLive();
    this.machineRequireConfirm(input, "Deleting a blueprint");
    this.machineBlueprint(input.id);
    const removed = await app.rpc("MachinesBlueprintRpc.delete", {
      id: input.id,
      scope: USER_SCOPE
    });
    if (removed === false) throw contractError("OPERATION_FAILED", "The service did not delete the blueprint");
    await this.machineReload(["blueprints"]);
    return {
      id: input.id
    };
  });
  machinesImagePull = command({
    id: "machines.image.pull", risk: "local-write",
    description: "Start pulling a container (OCI), VM or system-container image by reference (downloads data). The pull continues in the background: verified only that the owning service reports the pull operation running or completed, never failed or cancelled. Read the operation (machines.inventory kind operations) for completion and cancel it with machines.operation.cancel.",
    inputSchema: machinesImagePullSchema,
    enabled: function () {
      return this.machineReady;
    },
    timeoutMs: 30000,
    verify: async function (_input, result) {
      const found = await this.machineFetchOperation(result.operationId);
      return {
        passed: ["running", "completed"].includes(found?.status),
        status: found?.status || "missing",
        operationId: result.operationId
      };
    }
  }, async function ({
    type,
    reference
  }) {
    const app = this.machineLive();
    const providerType = imageProviderType(type);
    if (!providerType) throw contractError("INVALID_COMMAND_INPUT", `Unknown image type: ${type}`);
    const operation = await app.rpc("MachinesImageRpc.pull", {
      type: providerType,
      reference: this.machineRequireText(reference, "image reference", 256)
    });
    if (!operation || typeof operation !== "object" || !operation.id) throw contractError("OPERATION_FAILED", "The service did not return the pull operation");
    await this.machineReload(["operations", "images"]);
    return {
      type: providerType,
      reference,
      operationId: text(operation.id, 64),
      status: text(operation.status || "running", 16)
    };
  });
  machinesImageDelete = command({
    id: "machines.image.delete", risk: "destructive",
    description: "DESTRUCTIVE: delete one cached image by exact id and type. Needs confirm:true after the user approves. Verified by the owning service no longer listing that cached image.",
    inputSchema: machinesImageDeleteSchema,
    enabled: function () {
      return this.machineReady;
    },
    timeoutMs: 30000,
    verify: async function (input) {
      // The engine deletes an image through an asynchronous operation: poll until it is gone, bounded.
      const gone = images => !images.some(image => image.id === input.id && image.isCached === true);
      let images = await this.machineFetchImages();
      for (let attempt = 0; attempt < 40 && !gone(images); attempt += 1) {
        await sleep(250);
        images = await this.machineFetchImages();
      }
      return {
        passed: gone(images)
      };
    }
  }, async function (input) {
    const app = this.machineLive();
    this.machineRequireConfirm(input, "Deleting a cached image");
    const providerType = imageProviderType(input.type);
    if (!providerType) throw contractError("INVALID_COMMAND_INPUT", `Unknown image type: ${input.type}`);
    const row = (app.images || []).find(item => item.id === input.id);
    if (!row) throw contractError("TARGET_NOT_FOUND", "No cached image has that id");
    if (row.isCached !== true) throw contractError("CONTROL_NOT_ACTIONABLE", "That image is a catalog entry that is not cached");
    await app.rpc("MachinesImageRpc.delete", {
      type: providerType,
      id: input.id
    });
    await this.machineReload(["images"]);
    return {
      id: input.id
    };
  });
  machinesOperationCancel = command({
    id: "machines.operation.cancel", risk: "local-write",
    description: "Cancel one running background operation by exact id. Verified by the owning service reporting it cancelled.",
    inputSchema: machinesOperationCancelSchema,
    enabled: function () {
      return this.machineReady;
    },
    timeoutMs: 30000,
    verify: async function (input) {
      const found = await this.machineFetchOperation(input.id);
      return {
        passed: found?.status === "cancelled",
        status: found?.status || "missing"
      };
    }
  }, async function ({
    id
  }) {
    const app = this.machineLive();
    this.machineOperation(id);
    await app.rpc("MachinesOperationRpc.cancel", {
      id
    });
    await this.machineReload(["operations"]);
    return {
      id
    };
  });
  machineSubscribe(listener) {
    this._machinesListeners.add(listener);
    return () => this._machinesListeners.delete(listener);
  }
  machineNotify() {
    for (const listener of [...this._machinesListeners]) {
      try {
        listener();
      } catch {/* observer failure cannot corrupt the model */}
    }
  }
  get machineAlive() {
    return !this.destroyed && !this._componentDisposed && !this.destroyed;
  }
  get machineReady() {
    return this.machineAlive && Boolean(this.contentEl) && this.loadState?.status !== "loading";
  }
  /** True once the shell exists, so a refresh may run even while the first load is still failing. */

  /** True once the shell exists, so a refresh may run even while the first load is still failing. */
  get machineMounted() {
    return this.machineAlive && Boolean(this.contentEl);
  }
  machineLive() {
    if (!this.machineAlive) throw contractError("STALE_TARGET", "The Machines window changed or was closed");
    if (!this.machineReady) throw contractError("TARGET_NOT_READY", "Machines is still loading");
    return this;
  }

  // ---- lookups (exact ids only; never names or positions) --------------------------------------------------------------------

  // ---- lookups (exact ids only; never names or positions) --------------------------------------------------------------------

  machineFind(kind, id) {
    const found = (this[kind] || []).find(item => item.id === id);
    if (!found) throw contractError("TARGET_NOT_FOUND", `No ${kind.replace(/s$/, "")} has that id`);
    return found;
  }
  machineEnvironment(id) {
    return this.machineFind("environments", id);
  }
  machineWorkload(id) {
    return this.machineFind("workloads", id);
  }
  machineComponent(id) {
    return this.machineFind("components", id);
  }
  machineResource(id) {
    return this.machineFind("resources", id);
  }
  machineBlueprint(id) {
    return this.machineFind("blueprints", id);
  }
  machineOperation(id) {
    return this.machineFind("operations", id);
  }
  machineRequireConfirm(input, what) {
    if (input.confirm !== true) throw contractError("CONTROL_NOT_ACTIONABLE", `${what} needs confirm:true after the user approves`);
  }
  machineRequireText(value, what, max = 64) {
    const trimmed = String(value ?? "").trim();
    if (!trimmed || trimmed.length > max || /[\x00-\x1f\x7f]/u.test(trimmed)) throw contractError("INVALID_COMMAND_INPUT", `A printable ${what} of at most ${max} characters is required`);
    return trimmed;
  }

  // ---- reading ---------------------------------------------------------------------------------------------------------------

  /** Re-read collections from the owning services. A failure is recorded per collection, never silently turned into "empty". */

  // ---- reading ---------------------------------------------------------------------------------------------------------------

  /** Re-read collections from the owning services. A failure is recorded per collection, never silently turned into "empty". */
  async machineReload(kinds = COLLECTION_KINDS) {
    const app = this;
    // Overlapping refreshes can have different scopes. Only supersede their common collections.
    const latest = this._collectionRequests ||= new Map();
    const request = Symbol();
    for (const kind of kinds) latest.set(kind, request);
    const results = await Promise.all(kinds.map(async kind => {
      const spec = COLLECTIONS[kind];
      try {
        const value = await app.rpc(spec.rpc, spec.params);
        if (!Array.isArray(value)) throw new Error("Invalid Machines collection");
        return [kind, value, null];
      } catch (error) {
        return [kind, null, text(error?.message || error, 200)];
      }
    }));
    if (!this.machineAlive) return;
    const errors = {
      ...(app.loadState?.errors || {})
    };
    const current = [];
    for (const [kind, value, error] of results) {
      if (latest.get(kind) !== request) continue;
      current.push(kind);
      if (error) errors[kind] = error;else {
        app[kind] = value;
        delete errors[kind];
      }
    }
    if (!current.length) return;
    app.loadState = {
      status: Object.keys(errors).length ? "error" : "ready",
      errors
    };
    app.afterCollectionsChanged?.(current);
    this.machineNotify();
  }
  machineHealthOf(component) {
    return component?.live?.health || "unknown";
  }
  machineComponentRow(component) {
    return {
      id: text(component.id, 64),
      name: text(component.name, 64),
      environmentId: text(component.environmentId, 64),
      workloadId: text(component.workloadId, 64),
      runtimeType: text(component.runtimeType, 32),
      health: text(this.machineHealthOf(component), 24),
      providerStatus: text(component.live?.providerStatus || "", 32),
      throwaway: component.throwaway === true
    };
  }

  /** At most TAB_LIMIT tabs, but the active tab is always among them so a state read never hides the tab being acted on. */

  /** At most TAB_LIMIT tabs, but the active tab is always among them so a state read never hides the tab being acted on. */
  machineBoundedTabs(app) {
    const all = app._tabs || [];
    if (all.length <= TAB_LIMIT) return all;
    const head = all.slice(0, TAB_LIMIT);
    const active = all.find(item => item.id === app.activeTabId);
    if (active && !head.includes(active)) head[TAB_LIMIT - 1] = active;
    return head;
  }
  machineHasTab(tabId) {
    return (this._tabs || []).some(item => item.id === tabId);
  }
  machineSnapshot() {
    const app = this;
    if (!this.machineMounted) return {
      ready: false,
      load: {
        status: "loading",
        failed: []
      },
      tabs: [],
      activeTab: null,
      counts: {},
      dialogOpen: false
    };
    const tab = app.currentTab;
    const tabRow = item => ({
      id: text(item.id, 64),
      title: item.customTitle ? text(item.customTitle, 64) : null,
      scope: {
        type: text(item.scope?.type, 24),
        id: item.scope?.id ? text(item.scope.id, 64) : null
      },
      workloadId: item.workloadId || null,
      componentId: item.componentId || null,
      subView: text(item.subView, 24),
      active: item.id === app.activeTabId
    });
    return {
      ready: this.machineReady,
      load: {
        status: text(app.loadState?.status || "loading", 16),
        failed: Object.keys(app.loadState?.errors || {}).slice(0, COLLECTION_KINDS.length)
      },
      activeTab: tab ? tabRow(tab) : null,
      terminal: tab?.componentId && tab.subView === "terminal" ? {
        componentId: text(tab.componentId, 64),
        connected: Boolean(app.terminalSessionFor?.(tab.componentId))
      } : null,
      tabCount: (app._tabs || []).length,
      tabs: this.machineBoundedTabs(app).map(tabRow),
      counts: Object.fromEntries(COLLECTION_KINDS.map(kind => [kind, (app[kind] || []).length])),
      dialogOpen: Boolean(app.container?.querySelector?.(".machines-modal-overlay"))
    };
  }

  /** Bounded, deliberate summaries: ids, names and lifecycle state only. */

  /** Bounded, deliberate summaries: ids, names and lifecycle state only. */
  machineInventory({
    kind,
    environmentId,
    workloadId,
    limit = 25,
    offset = 0
  } = {}) {
    if (!this.machineMounted) return {
      ready: false,
      kind,
      total: 0,
      offset,
      rows: [],
      truncated: false
    };
    const app = this;
    let rows;
    switch (kind) {
      case "environments":
        rows = (app.environments || []).map(item => ({
          id: text(item.id, 64),
          name: text(item.name, 64),
          isDefault: item.isDefault === true,
          health: text(item.live?.health || "unknown", 24)
        }));
        break;
      case "workloads":
        rows = (app.workloads || []).filter(item => !environmentId || item.environmentId === environmentId).map(item => ({
          id: text(item.id, 64),
          name: text(item.name, 64),
          environmentId: text(item.environmentId, 64),
          health: text(item.live?.health || "unknown", 24),
          components: (app.components || []).filter(c => c.workloadId === item.id).length
        }));
        break;
      case "components":
        rows = (app.components || []).filter(item => (!environmentId || item.environmentId === environmentId) && (!workloadId || item.workloadId === workloadId)).map(item => this.machineComponentRow(item));
        break;
      case "resources":
        rows = (app.resources || []).filter(item => (!environmentId || item.environmentId === environmentId) && (!workloadId || item.workloadId === workloadId)).map(item => ({
          id: text(item.id, 64),
          name: text(item.name, 64),
          type: text(item.type, 24),
          environmentId: text(item.environmentId, 64),
          workloadId: item.workloadId ? text(item.workloadId, 64) : null,
          ownership: text(item.ownership, 16)
        }));
        break;
      case "blueprints":
        rows = (app.blueprints || []).map(item => ({
          id: text(item.id, 96),
          name: text(item.metadata?.name, 64),
          category: text(item.metadata?.category, 32),
          components: (item.components || []).length
        }));
        break;
      case "images":
        rows = (app.images || []).map(item => ({
          id: text(item.id, 128),
          name: text(item.name, 96),
          type: text(item.type, 24),
          provider: text(item.provider, 16),
          status: text(item.status, 16),
          cached: item.isCached === true
        }));
        break;
      case "operations":
        rows = (app.operations || []).map(item => ({
          id: text(item.id, 64),
          type: text(item.type, 32),
          status: text(item.status, 16),
          progress: Math.round(Number(item.progress) || 0),
          message: text(item.message, 160)
        }));
        break;
      default:
        throw contractError("INVALID_COMMAND_INPUT", `Unknown inventory kind: ${kind}`);
    }
    const page = rows.slice(offset, offset + Math.min(limit, ROW_LIMIT));
    return {
      ready: this.machineReady,
      kind,
      total: rows.length,
      offset,
      rows: page,
      truncated: rows.length > offset + page.length
    };
  }

  // ---- independent read-back (the owning service, not the window's own copy) ---------------------------------------------------

  // ---- independent read-back (the owning service, not the window's own copy) ---------------------------------------------------

  async machineFetchComponents(workloadId) {
    const list = await this.rpc("MachinesComponentRpc.list", {
      ...(workloadId ? {
        workloadId
      } : {}),
      scope: USER_SCOPE
    });
    return Array.isArray(list) ? list : [];
  }
  async machineFetchComponent(id) {
    return (await this.machineFetchComponents()).find(item => item.id === id) || null;
  }
  async machineFetchEnvironment(id) {
    return ((await this.rpc("MachinesEnvironmentRpc.list", {
      scope: USER_SCOPE
    })) || []).find(item => item.id === id) || null;
  }
  async machineFetchWorkload(id) {
    return ((await this.rpc("MachinesWorkloadRpc.list", {
      scope: USER_SCOPE
    })) || []).find(item => item.id === id) || null;
  }
  async machineFetchBlueprint(id) {
    return ((await this.rpc("MachinesBlueprintRpc.list", {
      scope: USER_SCOPE
    })) || []).find(item => item.id === id) || null;
  }
  async machineFetchResource(id) {
    return ((await this.rpc("MachinesResourceRpc.list", {
      scope: USER_SCOPE
    })) || []).find(item => item.id === id) || null;
  }

  // ---- navigation ------------------------------------------------------------------------------------------------------------

  async machineLifecycle(method, {
    id,
    force
  }) {
    const app = this.machineLive();
    this.machineComponent(id);
    await app.rpc(`MachinesComponentRpc.${method}`, {
      id,
      ...(force === true ? {
        force: true
      } : {}),
      scope: USER_SCOPE
    });
    await this.machineReload(["components", "workloads"]);
    return {
      id,
      health: text(this.machineHealthOf(this.components.find(item => item.id === id)), 24)
    };
  }

  // ---- graphical console (native SPICE viewer; every control is read back from the viewer's own status) ----------------------

  /** The viewer session of a running VM whose display tab is open. */
  async machineConsoleSession(id) {
    const app = this.machineLive();
    const component = this.machineComponent(id);
    if (component.runtimeType !== "incus-vm") throw contractError("CONTROL_NOT_ACTIONABLE", "Only virtual machine components have a graphical console");
    if (this.machineHealthOf(component) !== "running") throw contractError("CONTROL_NOT_ACTIONABLE", "The virtual machine is not running");
    const sessionId = `native-${id}`;
    try {
      await app.rpc("MachinesConsoleRpc.getViewerStatus", {
        sessionId
      });
    } catch {
      throw contractError("CONTROL_NOT_ACTIONABLE", "Open the component's display first (machines.component.open with view display) and wait until it is connected");
    }
    return {
      app,
      sessionId
    };
  }
  async machineFetchViewerStatus(id) {
    return this.rpc("MachinesConsoleRpc.getViewerStatus", {
      sessionId: `native-${id}`
    });
  }

  /** What the display tab shows for the pin: the view flag, the capability bar flag and the rendered button state (when present). */
  machineConsoleHudState(id) {
    const view = this.currentViewInstance;
    if (!view || view.component?.id !== id) return null;
    const bar = view.capabilityBar;
    const button = bar?.container?.querySelector?.(".capability-pin-btn");
    return {
      view: view.isPinned === true,
      bar: bar?.isPinned === true,
      button: button ? button.classList.contains("pinned") : null
    };
  }

  /** Queues a named combination on the viewer's SPICE inputs channel. Dispatch evidence only: guest effect is not observable. */

  async machineFetchTerminalSessions() {
    return (await this.rpc("TerminalRpc.listSessions")) || [];
  }

  /** Bounded log text, newest lines last. Log content is private to the user: callers should summarize, not forward it. */

  async machineFetchOperation(id) {
    return ((await this.rpc("MachinesOperationRpc.list")) || []).find(item => item.id === id) || null;
  }
  async machineFetchImages() {
    return (await this.rpc("MachinesImageRpc.list", {
      category: "all"
    })) || [];
  }
  async verifyMachineComponent(input, wanted, label = "component") {
    const component = await observe(() => this.machineFetchComponent(input.id), healthIs(...wanted));
    return {
      passed: healthIs(...wanted)(component),
      health: component?.live?.health || "missing",
      providerStatus: component?.live?.providerStatus || null,
      target: label
    };
  }
  async verifyMachineWorkload(input, wanted) {
    const components = await observe(() => this.machineFetchComponents(input.id), items => items.every(healthIs(...wanted)));
    return {
      passed: components.every(healthIs(...wanted)),
      components: components.length,
      states: [...new Set(components.map(item => item.live?.health || "unknown"))]
    };
  }
  static styles = `
    ${OsAppShellBase.styles}

    /* OS Theme Tokens and Responsive Surface Integration */
    :root, [data-bs-theme="light"], body[data-bs-theme="light"] {
      --machines-primary: var(--os-accent, #6366f1);
      --machines-primary-hover: var(--os-accent-hover, color-mix(in srgb, var(--machines-primary) 85%, #000));
      --machines-accent-surface: color-mix(in srgb, var(--machines-primary) 12%, transparent);
      --machines-accent-border: color-mix(in srgb, var(--machines-primary) 28%, transparent);
      --machines-bg: var(--os-surface-0, var(--os-bg, #f8fafc));
      --machines-sidebar-bg: var(--os-surface-1, #ffffff);
      --machines-card-bg: var(--os-surface-2, #ffffff);
      --machines-card-subtle: var(--os-surface-1, #f1f5f9);
      --machines-border: var(--os-border-subtle, var(--os-border, #e2e8f0));
      --machines-text: var(--os-text-primary, #0f172a);
      --machines-muted: var(--os-text-muted, #64748b);
      --machines-radius-sm: var(--os-radius-sm, 6px);
      --machines-radius-md: var(--os-radius-md, 8px);
      --machines-radius-lg: var(--os-radius-lg, 12px);
    }

    [data-bs-theme="dark"], :root[data-bs-theme="dark"], body[data-bs-theme="dark"] {
      --machines-primary: var(--os-accent, #6366f1);
      --machines-primary-hover: var(--os-accent-hover, color-mix(in srgb, var(--machines-primary) 85%, #fff));
      --machines-accent-surface: color-mix(in srgb, var(--machines-primary) 14%, transparent);
      --machines-accent-border: color-mix(in srgb, var(--machines-primary) 32%, transparent);
      --machines-bg: var(--os-surface-0, var(--os-bg, #0b0d12));
      --machines-sidebar-bg: var(--os-surface-1, #11141b);
      --machines-card-bg: var(--os-surface-2, #181c25);
      --machines-card-subtle: var(--os-surface-1, #11141b);
      --machines-border: var(--os-border-subtle, var(--os-border, rgba(255, 255, 255, 0.08)));
      --machines-text: var(--os-text-primary, #f8fafc);
      --machines-muted: var(--os-text-muted, #94a3b8);
    }

    .oas-workspace {
      padding: 0 !important;
      padding-block-start: 0 !important;
    }

    /* 3-Column Workspace Layout */
    .machines-3col-workspace {
      display: flex;
      inline-size: 100%;
      block-size: 100%;
      min-inline-size: 0;
      min-block-size: 0;
      overflow: hidden;
      background: var(--machines-bg);
    }

    /* Column 1: Workloads (~240px) */
    .machines-col-workloads {
      inline-size: 240px;
      min-inline-size: 240px;
      flex: 0 0 240px;
      block-size: 100%;
      background: var(--os-surface-1, #0f172a);
      border-inline-end: 1px solid var(--machines-border);
      display: flex;
      flex-direction: column;
      overflow: hidden;
    }

    /* Column 2: Components (~280px) */
    .machines-col-components {
      inline-size: 280px;
      min-inline-size: 280px;
      flex: 0 0 280px;
      block-size: 100%;
      background: var(--os-surface-1, #0f172a);
      border-inline-end: 1px solid var(--machines-border);
      display: flex;
      flex-direction: column;
      overflow: hidden;
    }

    /* Column 3: Details Area (flex: 1) */
    .machines-col-details {
      flex: 1 1 auto;
      inline-size: 100%;
      block-size: 100%;
      min-inline-size: 0;
      min-block-size: 0;
      display: flex;
      flex-direction: column;
      overflow: hidden;
      background: var(--machines-bg);
      position: relative;
    }

    .machines-col-header {
      padding: 10px 14px;
      border-block-end: 1px solid var(--machines-border);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      font-size: 0.8125rem;
      font-weight: 700;
      color: var(--machines-text);
      background: var(--os-surface-1, #0f172a);
      flex-shrink: 0;
      min-height: 42px;
      box-sizing: border-box;
    }

    .machines-col-list {
      flex: 1 1 auto;
      overflow-y: auto;
      padding: 6px;
      display: flex;
      flex-direction: column;
      gap: 3px;
    }

    .machines-col-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 8px 10px;
      border-radius: var(--os-radius-md, 8px);
      cursor: pointer;
      color: var(--machines-text);
      font-size: 0.8125rem;
      font-weight: 500;
      transition: all var(--os-motion-duration-fast) var(--os-motion-easing-standard);
      user-select: none;
      border: 1px solid transparent;
    }

    .machines-col-item:hover {
      background: var(--os-hover-bg, rgba(255, 255, 255, 0.05));
    }

    .machines-col-item.active {
      background: var(--os-surface-2, rgba(99, 102, 241, 0.15));
      border-color: color-mix(in srgb, var(--os-accent) 30%, transparent);
      color: var(--os-accent, #6366f1);
      font-weight: 650;
    }

    .machines-col-item-title {
      display: flex;
      align-items: center;
      gap: 8px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      flex: 1;
    }

    .machines-col-item-sub {
      font-size: 0.6875rem;
      color: var(--machines-muted);
      margin-top: 2px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .machines-mini-btn {
      border: none;
      background: transparent;
      color: var(--machines-muted);
      inline-size: 24px;
      block-size: 24px;
      border-radius: var(--machines-radius-sm);
      cursor: pointer;
      display: grid;
      place-items: center;
      transition: background var(--os-t-fast, var(--os-motion-duration-fast) var(--os-motion-easing-standard));
    }

    .machines-mini-btn:hover {
      background: var(--os-hover-bg, rgba(127, 127, 127, 0.16));
      color: var(--machines-text);
    }

    /* Main Area */
    .machines-main {
      flex: 1 1 auto !important;
      inline-size: 100% !important;
      block-size: 100% !important;
      min-inline-size: 0 !important;
      min-block-size: 0 !important;
      display: flex !important;
      flex-direction: column !important;
      overflow: hidden !important;
      background: var(--machines-bg) !important;
    }

    /* Header */
    .machines-header {
      min-block-size: 50px;
      block-size: 50px;
      padding-inline: 18px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      border-block-end: 1px solid var(--machines-border);
      background: var(--machines-sidebar-bg);
      flex-shrink: 0;
      gap: 12px;
    }

    .machines-header-title {
      font-size: var(--os-text-md);
      font-weight: 750;
      color: var(--machines-text);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .machines-search-wrap {
      flex: 0 1 280px;
      display: flex;
      align-items: center;
      background: var(--os-surface-2, color-mix(in srgb, var(--machines-bg) 70%, transparent));
      border: 1px solid var(--machines-border);
      border-radius: var(--machines-radius-md);
      padding: 6px 12px;
      transition: border-color var(--os-t-fast, var(--os-motion-duration-fast) var(--os-motion-easing-standard));
    }

    .machines-search-wrap:focus-within {
      border-color: var(--machines-primary);
      box-shadow: var(--os-focus-ring, 0 0 0 2px color-mix(in srgb, var(--machines-primary) 30%, transparent));
    }

    .machines-search-input {
      inline-size: 100%;
      background: transparent;
      border: none;
      outline: none;
      font-size: var(--os-field-size);
      color: var(--machines-text);
    }

    .machines-search-input::placeholder {
      color: var(--machines-muted);
    }

    /* Tab Bar */
    .machines-tab-bar {
      min-block-size: 38px;
      block-size: 38px;
      padding-inline: 12px;
      display: flex;
      align-items: center;
      gap: 5px;
      border-block-end: 1px solid var(--machines-border);
      background: color-mix(in srgb, var(--machines-bg) 92%, var(--os-scrim-color));
      flex-shrink: 0;
      overflow-x: auto;
    }

    .machines-tab {
      display: flex;
      align-items: center;
      gap: 7px;
      padding: 5px 11px;
      border-radius: var(--machines-radius-sm);
      font-size: var(--os-tab-size);
      font-weight: 550;
      color: var(--machines-muted);
      background: transparent;
      border: 1px solid transparent;
      cursor: pointer;
      white-space: nowrap;
      transition: background var(--os-t-fast, var(--os-motion-duration-fast) var(--os-motion-easing-standard)), color var(--os-t-fast, var(--os-motion-duration-fast) var(--os-motion-easing-standard));
    }

    .machines-tab:hover {
      background: var(--os-hover-bg, rgba(127, 127, 127, 0.12));
      color: var(--machines-text);
    }

    .machines-tab.active {
      background: color-mix(in srgb, var(--machines-primary) 18%, transparent);
      border-color: color-mix(in srgb, var(--machines-primary) 35%, transparent);
      color: var(--machines-text);
      font-weight: 650;
    }

    .machines-tab .tab-close {
      border: none;
      background: transparent;
      color: inherit;
      opacity: 0.6;
      padding: 1px 3px;
      cursor: pointer;
      border-radius: 3px;
      display: grid;
      place-items: center;
    }

    .machines-tab .tab-close:hover {
      opacity: 1;
      background: color-mix(in srgb, var(--os-text-primary) 15%, transparent);
    }

    /* Content Area */
    .machines-content {
      flex: 1 1 auto !important;
      inline-size: 100% !important;
      min-block-size: 0 !important;
      overflow: hidden !important;
      padding: 0 !important;
      box-sizing: border-box !important;
      display: flex !important;
      flex-direction: column !important;
    }

    /* Environment Header & Workspace */
    .machines-env-header {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      margin-bottom: 20px;
      gap: 16px;
    }

    .machines-env-title {
      font-size: calc(var(--os-text-base) * 1.5);
      font-weight: 750;
      margin: 0;
      color: var(--machines-text);
      letter-spacing: -0.01em;
    }

    .machines-env-desc {
      font-size: var(--os-text-sm);
      color: var(--machines-muted);
      margin: 4px 0 0;
    }

    .machines-env-title-row {
      display: flex;
      align-items: center;
      gap: 10px;
    }

    .machines-env-badge {
      font-size: var(--os-text-2xs);
      font-weight: 650;
      padding: 2px 8px;
      border-radius: var(--os-radius-pill);
      background: color-mix(in srgb, var(--machines-primary) 18%, transparent);
      color: var(--machines-primary);
    }

    .machines-env-metrics-glance {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }

    .glance-pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 5px 12px;
      border-radius: var(--os-radius-pill);
      font-size: var(--os-text-xs);
      font-weight: 600;
      background: var(--os-surface-2, rgba(255, 255, 255, 0.05));
      color: var(--machines-muted);
    }

    .glance-pill.running {
      background: color-mix(in srgb, var(--os-success) 18%, transparent);
      color: var(--os-success);
    }

    /* Cards Grid */
    .machines-card-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(320px, 1fr));
      gap: 16px;
    }

    .machines-card {
      background: var(--machines-card-bg);
      border: 1px solid var(--machines-border);
      border-radius: var(--machines-radius-lg);
      padding: 16px;
      display: flex;
      flex-direction: column;
      gap: 12px;
      transition: transform var(--os-t-fast, var(--os-motion-duration-fast) var(--os-motion-easing-standard)), border-color var(--os-t-fast, var(--os-motion-duration-fast) var(--os-motion-easing-standard)), box-shadow var(--os-t-fast, var(--os-motion-duration-fast) var(--os-motion-easing-standard));
      cursor: pointer;
    }

    .machines-card:hover {
      transform: translateY(-2px);
      border-color: color-mix(in srgb, var(--machines-primary) 40%, var(--machines-border));
      box-shadow: var(--os-shadow-md, 0 8px 24px rgba(0, 0, 0, 0.28));
    }

    .machines-card-header {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 10px;
    }

    .machines-card-title {
      font-size: calc(var(--os-text-base) * 1.107);
      font-weight: 700;
      color: var(--machines-text);
      display: flex;
      align-items: center;
      gap: 6px;
    }

    .machines-card-subtitle {
      font-size: var(--os-text-xs);
      color: var(--machines-muted);
      margin-top: 2px;
    }

    .machines-card-components {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }

    .comp-chip {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      font-size: var(--os-text-2xs);
      font-weight: 550;
      padding: 3px 8px;
      border-radius: var(--machines-radius-sm);
      background: var(--os-surface-3, rgba(255, 255, 255, 0.06));
      color: var(--machines-text);
    }

    .comp-chip.running {
      background: color-mix(in srgb, var(--os-success) 16%, transparent);
      color: var(--os-success);
    }

    .machines-card-metrics {
      display: flex;
      gap: 14px;
      font-size: var(--os-text-xs);
      color: var(--machines-muted);
      font-variant-numeric: tabular-nums;
    }

    .machines-card-footer {
      display: flex;
      align-items: center;
      gap: 8px;
      margin-top: auto;
      padding-top: 10px;
      border-top: 1px solid var(--machines-border);
    }

    /* State Pills */
    .machines-state-pill {
      font-size: var(--os-text-2xs);
      font-weight: 650;
      padding: 3px 10px;
      border-radius: var(--os-radius-pill);
      display: inline-flex;
      align-items: center;
      gap: 6px;
      white-space: nowrap;
    }

    .machines-state-pill.running {
      background: color-mix(in srgb, var(--os-success) 16%, transparent);
      color: var(--os-success);
    }

    .machines-state-pill.stopped {
      background: color-mix(in srgb, #94a3b8 14%, transparent);
      color: var(--machines-muted);
    }

    .env-dot {
      inline-size: 7px;
      block-size: 7px;
      border-radius: 50%;
      background: #64748b;
      flex-shrink: 0;
    }

    .env-dot.running {
      background: var(--os-success);
      box-shadow: 0 0 6px var(--os-success);
    }

    /* Buttons */
    .machines-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 7px;
      padding: 7px 14px;
      border-radius: var(--machines-radius-md);
      font-size: var(--os-text-sm);
      font-weight: 600;
      cursor: pointer;
      border: 1px solid transparent;
      transition: all var(--os-t-fast, var(--os-motion-duration-fast) var(--os-motion-easing-standard));
      white-space: nowrap;
    }

    .machines-btn-primary {
      background: var(--machines-primary);
      color: var(--os-on-color);
      box-shadow: 0 2px 8px color-mix(in srgb, var(--machines-primary) 35%, transparent);
    }

    .machines-btn-primary:hover {
      background: var(--machines-primary-hover);
      transform: translateY(-1px);
    }

    .machines-btn-secondary {
      background: var(--os-surface-2, rgba(255, 255, 255, 0.08));
      color: var(--machines-text);
      border-color: var(--machines-border);
    }

    .machines-btn-secondary:hover {
      background: var(--os-hover-bg, rgba(255, 255, 255, 0.14));
      border-color: color-mix(in srgb, var(--machines-primary) 30%, var(--machines-border));
    }

    .machines-btn-ghost {
      background: transparent;
      color: var(--machines-muted);
    }

    .machines-btn-ghost:hover {
      background: var(--os-hover-bg, rgba(255, 255, 255, 0.08));
      color: var(--machines-text);
    }

    /* Dropdown Menus */
    .machines-dropdown-menu {
      position: absolute;
      top: calc(100% + 4px);
      right: 0;
      z-index: 50;
      background: var(--machines-sidebar-bg);
      border: 1px solid var(--machines-border);
      border-radius: var(--machines-radius-md);
      box-shadow: var(--os-shadow-lg, 0 10px 30px rgba(0, 0, 0, 0.45));
      padding: 5px;
      display: flex;
      flex-direction: column;
      min-inline-size: 180px;
      backdrop-filter: blur(20px);
    }

    .machines-dropdown-item {
      display: flex;
      align-items: center;
      gap: 9px;
      border: none;
      background: transparent;
      padding: 7px 10px;
      border-radius: var(--machines-radius-sm);
      font-size: calc(var(--os-text-base) * 0.893);
      font-weight: 500;
      color: var(--machines-text);
      cursor: pointer;
      text-align: start;
      transition: background var(--os-motion-duration-fast) var(--os-motion-easing-standard);
    }

    .machines-dropdown-item:hover {
      background: var(--os-hover-bg, rgba(255, 255, 255, 0.08));
    }

    .machines-dropdown-divider {
      inline-size: 100%;
      block-size: 1px;
      background: var(--machines-border);
      margin: 4px 0;
    }

    /* Empty States */
    .machines-empty-state {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      padding: 48px 24px;
      text-align: center;
      color: var(--machines-muted);
    }

    .machines-empty-icon {
      font-size: calc(var(--os-text-base) * 2.857);
      color: var(--machines-muted);
      opacity: 0.5;
      margin-bottom: 12px;
    }

    .machines-empty-title {
      font-size: calc(var(--os-text-base) * 1.214);
      font-weight: 700;
      color: var(--machines-text);
    }

    .machines-empty-sub {
      font-size: var(--os-text-sm);
      margin-top: 4px;
      max-inline-size: 400px;
    }

    /* Status Strip */
    .machines-status-strip {
      min-block-size: 28px;
      block-size: 28px;
      padding-inline: 16px;
      display: flex;
      align-items: center;
      gap: 10px;
      background: var(--machines-sidebar-bg);
      border-block-start: 1px solid var(--machines-border);
      font-size: var(--os-text-xs);
      color: var(--machines-muted);
      flex-shrink: 0;
    }

    .machines-status-bar-bg {
      flex: 0 0 120px;
      block-size: 4px;
      border-radius: 2px;
      background: color-mix(in srgb, var(--os-text-primary) 10%, transparent);
      overflow: hidden;
    }

    .machines-status-bar-fill {
      block-size: 100%;
      background: var(--machines-primary);
      border-radius: 2px;
      transition: width var(--os-motion-duration-base) var(--os-motion-easing-standard);
    }

    /* Console & Terminal */
    .machines-console-container, .machines-terminal-container {
      display: flex;
      flex-direction: column;
      inline-size: 100%;
      block-size: 100%;
      background: var(--os-scrim-color);
      position: relative;
      overflow: hidden;
    }

    .machines-console-toolbar {
      padding: 8px 16px;
      background: color-mix(in srgb, var(--machines-sidebar-bg) 85%, transparent);
      backdrop-filter: blur(12px);
      border-block-end: 1px solid var(--machines-border);
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-shrink: 0;
    }

    .machines-console-viewport {
      flex: 1;
      display: flex;
      align-items: center;
      justify-content: center;
      position: relative;
      background: #05070c;
    }

    .machines-console-video {
      max-inline-size: 100%;
      max-block-size: 100%;
      object-fit: contain;
    }

    .machines-pointer-lock-hint {
      position: absolute;
      bottom: 20px;
      left: 50%;
      transform: translateX(-50%);
      background: color-mix(in srgb, var(--os-scrim-color) 75%, transparent);
      backdrop-filter: blur(8px);
      padding: 6px 14px;
      border-radius: var(--os-radius-pill);
      font-size: var(--os-text-xs);
      color: var(--os-on-color);
      pointer-events: none;
      border: 1px solid color-mix(in srgb, var(--os-text-primary) 15%, transparent);
    }

    /* Responsive Breakpoints */
    @media (max-width: 850px) {
      .machines-sidebar {
        inline-size: 56px !important;
        min-inline-size: 56px !important;
        flex: 0 0 56px !important;
      }
      .machines-brand span,
      .machines-nav-section-title span,
      .machines-nav-section-title button,
      .machines-nav-item .env-label,
      .machines-nav-item .nav-label {
        display: none !important;
      }
      .machines-nav-item {
        justify-content: center;
        margin: 2px 4px;
      }
      .machines-resource-summary {
        display: none !important;
      }
      .machines-card-grid {
        grid-template-columns: 1fr;
      }
    }

    @media (max-width: 560px) {
      .machines-header {
        padding-inline: 10px;
      }
      .machines-search-wrap {
        display: none;
      }
      .machines-env-header {
        flex-direction: column;
        align-items: flex-start;
      }
      .machines-content {
        padding: 0 !important;
      }
    }

    /* Sidebar Hide */
    .machines-sidebar.hidden {
      display: none !important;
    }

    /* Modals & Overlays */
    .machines-modal-overlay {
      position: fixed !important;
      inset: 0 !important;
      inline-size: 100vw !important;
      block-size: 100vh !important;
      background: color-mix(in srgb, var(--os-scrim-color) 75%, transparent) !important;
      backdrop-filter: blur(8px) !important;
      -webkit-backdrop-filter: blur(8px) !important;
      display: flex !important;
      align-items: center !important;
      justify-content: center !important;
      z-index: 100000 !important;
      pointer-events: auto !important;
    }

    .machines-modal {
      background: var(--machines-card-bg) !important;
      border: 1px solid var(--machines-border) !important;
      border-radius: var(--os-radius-lg, 12px) !important;
      box-shadow: var(--os-shadow-lg, 0 24px 60px rgba(0, 0, 0, 0.25)) !important;
      width: 900px !important;
      height: 620px !important;
      max-width: calc(100% - 40px) !important;
      max-height: calc(100% - 36px) !important;
      display: flex !important;
      flex-direction: column !important;
      overflow: hidden !important;
      color: var(--machines-text) !important;
      animation: machinesModalPop var(--os-motion-duration-fast) cubic-bezier(0.16, 1, 0.3, 1) !important;
    }

    @keyframes machinesModalPop {
      from { transform: scale(0.96); opacity: 0; }
      to { transform: scale(1); opacity: 1; }
    }

    .machines-modal-header {
      padding: 14px 20px !important;
      border-block-end: 1px solid var(--machines-border) !important;
      display: flex !important;
      align-items: center !important;
      justify-content: space-between !important;
      font-size: 1rem !important;
      font-weight: 700 !important;
      color: var(--machines-text) !important;
      flex-shrink: 0 !important;
    }

    .machines-modal-body {
      padding: 18px 20px !important;
      flex: 1 1 0 !important;
      min-height: 0 !important;
      overflow-y: auto !important;
      display: flex !important;
      flex-direction: column !important;
      gap: 14px !important;
    }

    .machines-modal-footer {
      padding: 12px 20px !important;
      border-block-start: 1px solid var(--machines-border) !important;
      display: flex !important;
      align-items: center !important;
      justify-content: flex-end !important;
      gap: 10px !important;
      background: var(--machines-card-subtle) !important;
    }

    .machines-form-group {
      display: flex !important;
      flex-direction: column !important;
      gap: 6px !important;
    }

    .machines-form-label {
      font-size: 0.8125rem !important;
      font-weight: 600 !important;
      color: var(--machines-text) !important;
    }

    .machines-form-input,
    .machines-form-select {
      background: var(--os-surface-0, var(--bs-body-bg, #ffffff)) !important;
      border: 1px solid var(--machines-border) !important;
      border-radius: var(--machines-radius-md) !important;
      color: var(--machines-text) !important;
      padding: 8px 12px !important;
      font-size: 0.875rem !important;
      outline: none !important;
      transition: border-color var(--os-motion-duration-fast) var(--os-motion-easing-standard), box-shadow var(--os-motion-duration-fast) var(--os-motion-easing-standard) !important;
    }

    .machines-form-input:focus,
    .machines-form-select:focus {
      border-color: var(--machines-primary) !important;
      box-shadow: 0 0 0 2px color-mix(in srgb, var(--os-accent) 20%, transparent) !important;
    }

    /* Universal Floating Dropdown Menu System */
    .machines-scope-menu {
      background: var(--machines-card-bg, var(--os-surface-1)) !important;
      border: 1px solid var(--machines-border) !important;
      border-radius: var(--os-radius-md, 10px) !important;
      box-shadow: var(--os-shadow-lg, 0 12px 32px rgba(0, 0, 0, 0.18)) !important;
      backdrop-filter: var(--os-surface-overlay-blur, blur(24px)) !important;
      -webkit-backdrop-filter: var(--os-surface-overlay-blur, blur(24px)) !important;
      padding: 6px !important;
      flex-direction: column !important;
      gap: 2px !important;
      z-index: 100000 !important;
    }

    .machines-scope-menu-item {
      display: flex !important;
      align-items: center !important;
      gap: 10px !important;
      padding: 7px 12px !important;
      border-radius: var(--os-radius-sm, 6px) !important;
      font-size: 0.8125rem !important;
      font-weight: 500 !important;
      cursor: pointer !important;
      color: var(--os-text-primary) !important;
      transition: all var(--os-motion-duration-fast) var(--os-motion-easing-standard) !important;
      user-select: none !important;
    }

    .machines-scope-menu-item:hover {
      background: var(--os-hover-bg, rgba(125, 125, 125, 0.08)) !important;
    }

    .machines-scope-menu-item.active {
      background: var(--os-active-bg, rgba(99, 102, 241, 0.12)) !important;
      color: var(--os-accent, #6366f1) !important;
      font-weight: 600 !important;
    }

    /* OS Theme Standard Buttons */
    .machines-btn {
      display: inline-flex !important;
      align-items: center !important;
      justify-content: center !important;
      gap: 6px !important;
      padding: 6px 14px !important;
      border-radius: var(--machines-radius-md, 8px) !important;
      font-size: 0.8125rem !important;
      font-weight: 600 !important;
      cursor: pointer !important;
      border: 1px solid transparent !important;
      transition: all var(--os-motion-duration-fast) var(--os-motion-easing-standard) !important;
      user-select: none !important;
    }

    .machines-btn[disabled] {
      opacity: 0.6 !important;
      pointer-events: none !important;
      cursor: not-allowed !important;
    }

    .machines-btn-primary {
      background: var(--machines-primary, #6366f1) !important;
      color: var(--os-on-color) !important;
    }
    .machines-btn-primary:hover:not([disabled]) {
      background: var(--machines-primary-hover, #4f46e5) !important;
    }

    .machines-btn-secondary {
      background: var(--machines-card-subtle, #f1f5f9) !important;
      color: var(--os-text-primary) !important;
      border-color: var(--machines-border) !important;
    }
    .machines-btn-secondary:hover:not([disabled]) {
      background: var(--os-hover-bg, rgba(125, 125, 125, 0.1)) !important;
    }

    .machines-btn-ghost {
      background: transparent !important;
      color: var(--os-text-primary) !important;
    }
    .machines-btn-ghost:hover:not([disabled]) {
      background: var(--os-hover-bg, rgba(125, 125, 125, 0.08)) !important;
    }

    .machines-btn-ghost.text-danger {
      color: var(--bs-danger, #ef4444) !important;
    }
    .machines-btn-ghost.text-danger:hover:not([disabled]) {
      background: color-mix(in srgb, var(--os-danger) 10%, transparent) !important;
    }

    .machines-form-input:focus,
    .machines-form-select:focus {
      border-color: var(--machines-primary) !important;
    }

    /* Capability Bar & Fullscreen HUD */
    .machines-capability-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 8px 16px;
      background: var(--machines-sidebar-bg);
      border-block-end: 1px solid var(--machines-border);
      flex-shrink: 0;
      transition: transform var(--os-motion-duration-base) cubic-bezier(0.16, 1, 0.3, 1), opacity var(--os-motion-duration-base) var(--os-motion-easing-standard);
      z-index: 100;
    }

    .machines-capability-switcher {
      display: flex;
      align-items: center;
      gap: 4px;
      background: var(--os-surface-0, #090d16);
      padding: 3px;
      border-radius: var(--os-radius-md, 8px);
      border: 1px solid var(--machines-border);
    }

    .capability-btn {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 5px 12px;
      border-radius: var(--os-button-radius);
      background: transparent;
      border: none;
      color: var(--machines-muted);
      font-size: var(--os-button-size);
      font-weight: var(--os-button-weight);
      cursor: pointer;
      transition: all var(--os-motion-duration-fast) var(--os-motion-easing-standard);
    }

    .capability-btn:hover {
      color: var(--machines-text);
      background: color-mix(in srgb, var(--os-text-primary) 5%, transparent);
    }

    .capability-btn.active {
      background: var(--os-surface-2, rgba(99, 102, 241, 0.2));
      color: var(--machines-primary);
      font-weight: 650;
    }

    .machines-capability-bar.fullscreen-hud {
      position: fixed;
      top: 0;
      left: 50%;
      transform: translate(-50%, -110%);
      border-radius: 0 0 var(--os-radius-lg, 12px) var(--os-radius-lg, 12px);
      box-shadow: 0 12px 36px color-mix(in srgb, var(--os-shadow-color) 80%, transparent);
      border: 1px solid var(--machines-border);
      border-top: none;
      background: rgba(15, 23, 42, 0.85);
      backdrop-filter: blur(16px);
      -webkit-backdrop-filter: blur(16px);
      opacity: 0;
      pointer-events: none;
    }

    .machines-capability-bar.fullscreen-hud.revealed {
      transform: translate(-50%, 0);
      opacity: 1;
      pointer-events: auto;
    }

    .machines-capability-bar.fullscreen-hud.pinned {
      transform: translate(-50%, 0);
      opacity: 1;
      pointer-events: auto;
    }

    .machines-bar-vm-info {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: 0.8125rem;
      font-weight: 600;
      color: var(--machines-text);
      padding: 0 4px;
    }

    .machines-bar-controls {
      display: flex;
      align-items: center;
      gap: 6px;
      position: relative;
    }

    .capability-pin-btn.pinned {
      color: var(--machines-primary, #6366f1);
      background: var(--os-surface-2, rgba(99, 102, 241, 0.15));
    }

    .machines-capability-dropdown {
      position: absolute;
      top: calc(100% + 8px);
      right: 0;
      min-width: 220px;
      background: var(--os-surface-1, #0f172a);
      border: 1px solid var(--machines-border, rgba(255, 255, 255, 0.1));
      border-radius: var(--os-radius-md, 8px);
      box-shadow: 0 16px 36px color-mix(in srgb, var(--os-shadow-color) 60%, transparent);
      padding: 6px;
      z-index: 200;
      display: flex;
      flex-direction: column;
      gap: 2px;
      backdrop-filter: blur(16px);
      -webkit-backdrop-filter: blur(16px);
    }

    .machines-dropdown-item {
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 7px 12px;
      font-size: 0.8125rem;
      color: var(--machines-text, #f8fafc);
      border-radius: var(--os-radius-sm);
      cursor: pointer;
      user-select: none;
      transition: background var(--os-motion-duration-fast) var(--os-motion-easing-standard), color var(--os-motion-duration-fast) var(--os-motion-easing-standard);
    }

    .machines-dropdown-item:hover {
      background: var(--os-surface-2, rgba(99, 102, 241, 0.2));
      color: var(--machines-primary, #818cf8);
    }

    .machines-dropdown-badge {
      margin-inline-start: auto;
      font-size: 0.7rem;
      padding: 2px 6px;
      border-radius: var(--os-radius-xs);
      background: var(--os-surface-0, #090d16);
      border: 1px solid var(--machines-border, rgba(255, 255, 255, 0.1));
      color: var(--machines-muted, #94a3b8);
    }

    .machines-dropdown-divider {
      height: 1px;
      background: var(--machines-border, rgba(255, 255, 255, 0.08));
      margin: 4px 0;
    }
  `;
  STORAGE_KEY = "appmage.machines.tabsSession";
  constructor(config = {}) {
    super({
      appId: "org.appmage.Machines",
      title: "Machines",
      tabsEnabled: true,
      tabsClosable: true,
      tabsShortcutsEnabled: true,
      menuEnabled: true,
      ...config
    });
    this.environments = [];
    this.workloads = [];
    this.components = [];
    this.blueprints = [];
    this.images = [];
    this.operations = [];
    this.resources = [];
    this.loadState = {
      status: "loading",
      errors: {}
    };
    this._machinesListeners = new Set();
    this._pendingReloads = new Set();
    this._reloadTimer = null;
    this._tabs = [];
    this.activeTabId = null;
    this.currentViewInstance = null;
    this.sidebar = null;
    this.header = null;
    this.statusStrip = null;
    this.contentEl = null;
    this.applyStyles("OsMachinesApp-style", this.constructor.styles);
  }
  get currentTab() {
    return this._tabs.find(t => t.id === this.activeTabId) || this._tabs[0];
  }
  async initialize() {
    this.createShell();
    this.setWindowTitle(this.t("Machines"));
    this.setMenuModel([{
      id: "machines.tab.new",
      labelKey: "New Tab",
      icon: "plus-lg",
      hint: "Ctrl+T",
      action: () => this.runCommand("machines.tab.new")
    }, {
      id: "machines.tab.close",
      labelKey: "Close Tab",
      icon: "x-lg",
      hint: "Ctrl+W",
      action: () => this.runCommand("machines.tab.close", {
        tabId: this.activeTabId
      })
    }, {
      type: "separator"
    }, {
      id: "machines.refresh",
      labelKey: "Refresh",
      icon: "arrow-clockwise",
      action: () => this.runCommand("machines.refresh")
    }, {
      type: "separator"
    }, {
      labelKey: "Close",
      icon: "x-lg",
      hint: "Alt+F4",
      action: () => window.AppMageWindow?.control("close")
    }]);

    // Main 3-Column Workspace Container
    const main = this.el("main", "machines-main");
    this.workspaceHost.appendChild(main);

    // 1. Header with Scope Combobox and Context-Aware Scoped Controls
    this.header = new MachinesHeader(this, {
      onSelectScope: scope => this.runCommand("machines.scope.select", {
        type: scope?.type,
        ...(scope?.id ? {
          id: scope.id
        } : {})
      }),
      onNewVm: () => this.showCreateVmDialog(),
      onNewContainer: () => this.showCreateContainerDialog(),
      onNewSystemContainer: () => this.showCreateSystemContainerDialog(),
      onNewWorkload: () => this.showCreateWorkloadDialog(),
      onNewResource: () => this.showCreateResourceDialog(),
      onNewBlueprint: () => this.showCreateBlueprintDialog(),
      onNewEnv: () => this.showCreateEnvironmentDialog(),
      onPullImage: () => this.switchScope({
        type: "images",
        id: null
      }),
      onToggleFullscreen: () => this.currentViewInstance?.toggleFullscreen?.(),
      onComponentStart: c => this.startComponent(c.id),
      onComponentStop: c => this.stopComponent(c.id),
      onComponentRestart: c => this.restartComponent(c.id)
    });
    this.header.mount(main);

    // Enable native OsAppShellBase "+" add tab button in chrome
    this.enableAddTab(() => this.runCommand("machines.tab.new"));

    // 4. Content Viewport
    this.contentEl = this.el("div", "machines-content");
    main.appendChild(this.contentEl);

    // 5. Status Strip
    this.statusStrip = new MachinesStatusStrip(this);
    this.statusStrip.mount(main);
    await this.loadInitialData();
    this.restoreSession();
    this.pruneStaleTabs();
    this._shellRendered = true;
    this.updateTabs();
    this.renderCurrentTabWorkspace();
    this.setupEventSubscriptions();
    this.handleStartupIntent();
    await super.initialize();
  }
  handleStartupIntent() {
    const target = this.launchParameter("tab");
    if (target === "boxes" || target?.startsWith("boxes/")) {
      return this.openBoxes(true, target.split("/")[1]);
    }
    const intent = this.config?.intent;
    if (!intent) return;
    this.log.info(`Handling startup intent: ${intent.action}`);
    if (intent.action === "new-vm") {
      this.showCreateVmDialog();
    } else if (intent.action === "new-container") {
      this.showCreateContainerDialog();
    } else if (intent.action === "open-console" && intent.componentId) {
      const comp = this.components.find(c => c.id === intent.componentId);
      if (comp) this.openComponentConsole(comp);
    } else if (intent.action === "open-terminal" && intent.componentId) {
      const comp = this.components.find(c => c.id === intent.componentId);
      if (comp) this.openComponentTerminal(comp);
    } else if (intent.action === "open-env" && intent.environmentId) {
      this.switchScope({
        type: "environment",
        id: intent.environmentId
      });
    }
  }

  /** Read every collection from the owning services. A failed collection stays visible in loadState, never silently empty. */
  async loadInitialData() {
    this.loadState = {
      status: "loading",
      errors: {}
    };
    await this.machineReload();
  }
  async loadImages() {
    await this.machineReload(["images"]);
  }

  /** Called by the domain after collections were re-read: refresh everything derived from them. */
  afterCollectionsChanged(kinds = []) {
    if (kinds.includes("operations")) this.statusStrip?.setOperations(this.operations);
    if (kinds.includes("environments")) {
      const defaultEnv = this.environments.find(e => e.isDefault) || this.environments[0];
      this.sidebar?.setEnvironments(this.environments, defaultEnv?.id);
    }
    if (!this._shellRendered || this.destroyed) return;
    if (kinds.some(kind => kind !== "operations" && kind !== "images")) this.pruneStaleTabs();
    this.updateTabs();
    this.renderCurrentTabWorkspace();
  }

  /** An entity was removed: drop tabs that pointed at it and retarget a removed environment's tabs to the default one. */
  afterEntityRemoved({
    environmentId,
    workloadId,
    componentId
  } = {}) {
    const fallbackEnv = (this.environments.find(e => e.isDefault) || this.environments[0])?.id || null;
    this._tabs = this._tabs.filter(tab => !(componentId && tab.componentId === componentId || workloadId && tab.workloadId === workloadId && !tab.componentId));
    for (const tab of this._tabs) {
      if (workloadId && tab.workloadId === workloadId) tab.workloadId = null;
      if (environmentId && tab.scope?.type === "environment" && tab.scope.id === environmentId) {
        tab.scope = fallbackEnv ? {
          type: "environment",
          id: fallbackEnv
        } : {
          type: "launchpad",
          id: null
        };
        tab.workloadId = null;
        tab.componentId = null;
        tab.subView = "overview";
      }
    }
    if (!this._tabs.length) {
      this._tabs = [{
        id: `tab-${crypto.randomUUID()}`,
        scope: fallbackEnv ? {
          type: "environment",
          id: fallbackEnv
        } : {
          type: "launchpad",
          id: null
        },
        workloadId: null,
        componentId: null,
        subView: "overview",
        customTitle: null
      }];
    }
    if (!this._tabs.some(tab => tab.id === this.activeTabId)) this.activeTabId = this._tabs[0].id;
    this.saveSession();
    this.updateTabs();
    this.renderCurrentTabWorkspace();
  }

  /** Remove restored/persisted tabs whose environment, workload or component no longer exists. */
  pruneStaleTabs() {
    if (this.loadState?.status !== "ready") return;
    const has = (list, id) => (list || []).some(item => item.id === id);
    const fallbackEnv = (this.environments.find(e => e.isDefault) || this.environments[0])?.id || null;
    const kept = this._tabs.filter(tab => {
      if (tab.componentId && !has(this.components, tab.componentId)) {
        if (tab.subView !== "overview") return false;
        tab.componentId = null;
      }
      if (!tab.componentId && tab.workloadId && !has(this.workloads, tab.workloadId)) {
        tab.workloadId = null;
      }
      return true;
    });
    for (const tab of kept) {
      if (tab.scope?.type === "environment" && !has(this.environments, tab.scope.id)) tab.scope = fallbackEnv ? {
        type: "environment",
        id: fallbackEnv
      } : {
        type: "launchpad",
        id: null
      };
    }
    if (kept.length !== this._tabs.length) {
      this._tabs = kept.length ? kept : [];
      if (!this._tabs.length) this._tabs = [{
        id: `tab-${crypto.randomUUID()}`,
        scope: fallbackEnv ? {
          type: "environment",
          id: fallbackEnv
        } : {
          type: "launchpad",
          id: null
        },
        workloadId: null,
        componentId: null,
        subView: "overview",
        customTitle: null
      }];
      if (!this._tabs.some(tab => tab.id === this.activeTabId)) this.activeTabId = this._tabs[0].id;
    }
  }
  openCreateVmModal(envId = null, workloadId = null) {
    this.showCreateVmDialog(envId, workloadId);
  }
  openCreateContainerModal(envId = null, workloadId = null) {
    this.showCreateContainerDialog(envId, workloadId);
  }
  openCreateSystemContainerModal(envId = null, workloadId = null) {
    this.showCreateSystemContainerDialog(envId, workloadId);
  }
  setupEventSubscriptions() {
    const socket = this.socket;
    if (!socket) {
      this.log.debug("Socket not available, skipping event stream subscription");
      return;
    }
    this._machinesEventHandler = event => this.handleMachinesEvent(event);
    this._boxChanged = () => this.scheduleReload(["environments", "workloads", "components"]);
    this._boxesLink = ({ appId, tab } = {}) => {
      if (appId === "org.appmage.Machines" && (tab === "boxes" || tab?.startsWith("boxes/"))) this.openBoxes(true, tab.split("/")[1]);
    };
    socket.on("app:open-tab", this._boxesLink);
    socket.on("boxes-changed", this._boxChanged);
    socket.on("machines:event", this._machinesEventHandler);
    this._machinesEventSocket = socket;
  }

  /**
   * Service events carry the full envelope as `data` for state/deleted/operation events, so entities are never patched from a
   * partial payload: health changes are applied in place, structural changes re-read the owning collection.
   */
  handleMachinesEvent(event) {
    if (!event || this.destroyed) return;
    const type = String(event.type || "");
    const data = event.data || {};
    const payload = event.payload || data.payload || {};
    const componentId = event.componentId ?? data.componentId;
    this.log.debug(`Received machines event: ${type}`);
    if (type === "component.state.changed") {
      const component = this.components.find(item => item.id === componentId);
      if (component && payload.currentHealth) {
        component.live = {
          ...(component.live || {}),
          health: payload.currentHealth,
          providerStatus: payload.providerStatus ?? component.live?.providerStatus,
          ipv4: payload.ipv4 ?? component.live?.ipv4
        };
        this.machineNotify();
        this.afterCollectionsChanged(["components"]);
      }
      return;
    }
    if (type.startsWith("operation.")) {
      const operation = payload.operation || (payload.id ? payload : null);
      if (operation?.id) {
        const existing = this.operations.find(item => item.id === operation.id);
        if (existing) Object.assign(existing, operation);else this.operations.unshift(operation);
        this.machineNotify();
        this.afterCollectionsChanged(["operations"]);
      }
      return;
    }
    const kinds = {
      component: ["components", "workloads"],
      workload: ["workloads", "components"],
      environment: ["environments"],
      resource: ["resources"],
      blueprint: ["blueprints", "workloads", "components"],
      image: ["images"]
    }[type.split(".")[0]];
    if (kinds) this.scheduleReload(kinds);
  }

  /** Coalesce a burst of structural events into one re-read of the affected collections. */
  scheduleReload(kinds) {
    for (const kind of kinds) this._pendingReloads.add(kind);
    if (this._reloadTimer) return;
    this._reloadTimer = setTimeout(() => {
      this._reloadTimer = null;
      const batch = [...this._pendingReloads];
      this._pendingReloads.clear();
      if (!this.destroyed && batch.length) this.machineReload(batch).catch(error => this.log.warn("Machines reload failed", {
        message: error?.message
      }));
    }, EVENT_RELOAD_DELAY_MS);
  }
  saveSession() {
    try {
      const session = {
        tabs: this._tabs.map(t => ({
          id: t.id,
          scope: t.scope,
          workloadId: t.workloadId,
          componentId: t.componentId,
          subView: t.subView,
          customTitle: t.customTitle
        })),
        activeTabId: this.activeTabId
      };
      localStorage.setItem(this.STORAGE_KEY, JSON.stringify(session));
    } catch (err) {
      this.log.debug(`Session save note: ${err.message}`);
    }
  }
  restoreSession() {
    try {
      const raw = localStorage.getItem(this.STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed?.tabs) && parsed.tabs.length > 0) {
          this._tabs = parsed.tabs;
          this.activeTabId = parsed.activeTabId || this._tabs[0].id;
          return;
        }
      }
    } catch (err) {
      this.log.debug(`Session restore note: ${err.message}`);
    }

    // Default initial tab
    const defaultEnv = this.environments.find(e => e.isDefault) || this.environments[0];
    const firstTab = {
      id: `tab-${crypto.randomUUID()}`,
      scope: {
        type: "environment",
        id: defaultEnv?.id || null
      },
      workloadId: null,
      componentId: null,
      subView: "overview",
      customTitle: null
    };
    this._tabs = [firstTab];
    this.activeTabId = firstTab.id;
  }

  /**
   * Tab bar and shortcut entry points: run the shared command. The domain calls openLaunchpadTab/activateTab/removeTab below; those
   * names deliberately differ from OsAppShellBase.selectTab/closeTab, which own the tab strip and call back into onTab*.
   */
  onTabAdded() {
    this.runCommand("machines.tab.new");
  }
  onTabSelected(tabId) {
    this.runCommand("machines.tab.select", {
      tabId
    });
  }
  onTabClosed(tabId) {
    if (this._tabs.length > 1) this.runCommand("machines.tab.close", {
      tabId
    });
  }
  openLaunchpadTab() {
    const newTab = {
      id: `tab-${crypto.randomUUID()}`,
      scope: {
        type: "launchpad",
        id: null
      },
      workloadId: null,
      componentId: null,
      subView: "launchpad",
      customTitle: null
    };
    this._tabs.push(newTab);
    this.activeTabId = newTab.id;
    this.updateTabs();
    this.renderCurrentTabWorkspace();
    this.saveSession();
  }
  activateTab(tabId) {
    this.activeTabId = tabId;
    this.updateTabs();
    this.renderCurrentTabWorkspace();
    this.saveSession();
  }
  removeTab(tabId) {
    if (this._tabs.length <= 1) return;
    const idx = this._tabs.findIndex(t => t.id === tabId);
    if (idx === -1) return;
    const closedTab = this._tabs[idx];
    this._tabs.splice(idx, 1);
    if (this.activeTabId === tabId) {
      const nextActiveIdx = Math.min(idx, this._tabs.length - 1);
      this.activeTabId = this._tabs[nextActiveIdx].id;
    }
    if (closedTab?.componentId) {
      const otherTabUsingComp = this._tabs.some(t => t.componentId === closedTab.componentId);
      if (!otherTabUsingComp && this._cachedViews?.has(`term:${closedTab.componentId}`)) {
        const cached = this._cachedViews.get(`term:${closedTab.componentId}`);
        cached?.destroy?.(true);
        this._cachedViews.delete(`term:${closedTab.componentId}`);
      }
    }
    this.updateTabs();
    this.renderCurrentTabWorkspace();
    this.saveSession();
  }
  async onTabRenameRequested(tabId, currentTitle) {
    const tab = this._tabs.find(t => t.id === tabId);
    if (!tab) return;
    const newTitle = await this.promptDialog(this.t("Rename Tab:"), {
      title: this.t("Rename Tab"),
      defaultValue: currentTitle
    });
    if (newTitle !== null) await this.runCommand("machines.tab.rename", {
      tabId,
      title: String(newTitle).slice(0, 64)
    });
  }

  /** Domain entry point for machines.tab.rename. */
  renameTabTitle(tabId, title) {
    const tab = this._tabs.find(t => t.id === tabId);
    if (!tab) return;
    tab.customTitle = title;
    this.updateTabs();
    this.saveSession();
  }
  updateTabs() {
    const displayTabs = this._tabs.map(tab => {
      let title = tab.customTitle;
      let icon = "folder2";
      if (!title) {
        if (tab.componentId) {
          const comp = this.components.find(c => c.id === tab.componentId);
          const name = comp?.name || "Component";
          if (tab.subView === "display") {
            title = `${name} (Display)`;
            icon = "display";
          } else if (tab.subView === "terminal") {
            title = `${name} (Terminal)`;
            icon = "terminal";
          } else if (tab.subView === "logs") {
            title = `${name} (Logs)`;
            icon = "file-text";
          } else if (tab.subView === "metrics") {
            title = `${name} (Metrics)`;
            icon = "speedometer2";
          } else {
            title = name;
            icon = comp?.boxIcon || "cpu";
          }
        } else if (tab.scope?.type === "launchpad") {
          title = "New Tab";
          icon = "plus-circle";
        } else if (tab.workloadId) {
          const wl = this.workloads.find(w => w.id === tab.workloadId);
          title = wl ? wl.name : "Workload";
          icon = "layers";
        } else if (tab.scope?.type === "environment") {
          const env = this.environments.find(e => e.id === tab.scope.id);
          title = env ? env.name : "Environment";
          icon = "folder2";
        } else if (tab.scope?.type === "blueprints") {
          title = "Blueprints";
          icon = "boxes";
        } else if (tab.scope?.type === "images") {
          title = "Images";
          icon = "disc";
        } else {
          title = "Machines";
          icon = "cpu";
        }
      }
      return {
        id: tab.id,
        title,
        icon
      };
    });
    this.setTabs(displayTabs, this.activeTabId);
  }
  get activeEnvId() {
    if (this.currentTab?.scope?.type === "environment") {
      return this.currentTab.scope.id;
    }
    return this.environments[0]?.id || null;
  }
  refreshActiveWorkspace() {
    this.updateTabs();
    this.renderCurrentTabWorkspace();
    if (this.statusStrip) {
      this.statusStrip.setOperations(this.operations);
    }
  }
  renderCurrentTabWorkspace() {
    const tab = this.currentTab;
    if (!tab) return;

    // 1. Dedicated Component Surface (Display, Terminal, Logs, Metrics)
    if (tab.componentId && tab.subView !== "overview") {
      if (this.header?.container) {
        this.header.container.style.display = "none";
      }
      const comp = this.components.find(c => c.id === tab.componentId);
      this.header?.setContext(comp, tab.subView);
      if (tab.subView === "display") {
        this.switchView(MachinesConsoleView, view => view.setComponent(comp));
      } else if (tab.subView === "terminal") {
        this.switchView(MachinesTerminalView, view => view.setComponent(comp), `term:${comp?.id}`);
      } else if (tab.subView === "logs") {
        this.switchView(MachinesLogsView, view => view.setComponent(comp));
      } else if (tab.subView === "metrics") {
        this.switchView(MachinesMetricsView, view => view.setComponent(comp));
      } else {
        this.switchView(MachinesTerminalView, view => view.setComponent(comp), `term:${comp?.id}`);
      }
      return;
    }
    if (this.header?.container) {
      this.header.container.style.display = "flex";
    }
    // Synchronize Scope Selector in Header
    this.header?.setScope(tab.scope, this.environments);

    // 2. Launchpad (New Tab)
    if (tab.scope?.type === "launchpad") {
      this.header?.setContext(null, null);
      this.switchView(MachinesLaunchpadView, view => {
        view.setData(this.environments, this.workloads, this.components);
        view.callbacks = {
          onOpenEnv: envId => this.switchScope({
            type: "environment",
            id: envId
          }),
          onOpenScope: scope => {
            this.switchScope(scope);
          },
          onOpenComponent: (comp, subView) => {
            this.openComponentInNewTab(comp, subView);
          },
          onNewEnv: () => {
            this.showCreateEnvironmentDialog();
          }
        };
      });
      return;
    }

    // 3. Environment Workspace (Flagship 3-Column Canvas)
    if (tab.scope?.type === "environment") {
      const env = this.environments.find(e => e.id === tab.scope.id) || this.environments[0];
      this.header?.setContext(null, null);
      this.switchView(MachinesEnvironmentView, view => {
        view.setEnvironmentData(env, this.workloads.filter(w => w.environmentId === env?.id), this.components, tab);
      });
      return;
    }

    // 4. Global Catalogs
    if (tab.scope?.type === "blueprints") {
      this.header?.setContext(null, null);
      this.switchView(MachinesBlueprintsView, view => view.setBlueprints(this.blueprints));
      return;
    }
    if (tab.scope?.type === "images") {
      this.header?.setContext(null, null);
      this.switchView(MachinesImagesView, view => view.setImages(this.images));
      this.loadImages();
      return;
    }
  }

  /** Human entry point (header scope menu, sidebar, launchpad): runs the shared command. */
  switchScope(scope) {
    return this.runCommand("machines.scope.select", {
      type: scope?.type,
      ...(scope?.id ? {
        id: scope.id
      } : {})
    });
  }
  applyScope(scope) {
    const tab = this.currentTab;
    if (!tab) return;
    tab.scope = scope;
    tab.workloadId = null;
    tab.componentId = null;
    tab.subView = "overview";
    this.updateTabs();
    this.renderCurrentTabWorkspace();
    this.saveSession();
  }
  handleSubNav(subNav) {
    const tab = this.currentTab;
    if (!tab) return;
    tab.workloadId = null;
    tab.componentId = null;
    tab.subView = "overview";
    this.renderCurrentTabWorkspace();
  }
  openWorkload(workloadId) {
    return this.drillIntoWorkload(workloadId);
  }
  openEnvironment(envId) {
    this.applyScope({
      type: "environment",
      id: envId
    });
  }
  drillIntoWorkload(workloadId) {
    return this.runCommand("machines.workload.open", {
      id: workloadId
    });
  }
  showWorkload(workloadId) {
    const tab = this.currentTab;
    if (!tab) return;
    tab.workloadId = workloadId;
    tab.componentId = null;
    tab.subView = "overview";
    this.updateTabs();
    this.renderCurrentTabWorkspace();
    this.saveSession();
  }

  /** Switch the current tab to another surface of the same component (display, terminal, logs, metrics). */
  drillIntoComponent(component, subView = "overview") {
    const id = typeof component === "object" ? component?.id : component;
    return this.runCommand("machines.component.open", {
      id,
      view: subView,
      target: "current-tab"
    });
  }
  showComponentSurface(componentId, subView = "overview") {
    const tab = this.currentTab;
    if (!tab) return;
    const component = this.machineComponent(componentId);
    const workload = this.machineWorkload(component.workloadId);
    tab.scope = { type: "environment", id: workload.environmentId };
    tab.workloadId = workload.id;
    tab.componentId = componentId;
    tab.subView = subView;
    this.updateTabs();
    this.renderCurrentTabWorkspace();
    this.saveSession();
  }
  openComponentConsole(component) {
    this.openComponentInNewTab(component, "display");
  }
  openComponentTerminal(component) {
    this.openComponentInNewTab(component, "terminal");
  }
  openComponentLogs(component) {
    this.openComponentInNewTab(component, "logs");
  }
  openComponentMetrics(component) {
    this.openComponentInNewTab(component, "metrics");
  }
  openComponentInNewTab(component, subView = "overview") {
    const id = typeof component === "string" ? component : component?.id;
    if (!id) return null;
    return this.runCommand("machines.component.open", {
      id,
      view: subView
    });
  }
  openComponentTab(comp, subView = "overview") {
    if (!comp) return;
    const targetEnvId = comp.environmentId || (this.currentTab?.scope?.type === "environment" ? this.currentTab.scope.id : this.environments[0]?.id);
    const tab = {
      id: `tab-${crypto.randomUUID()}`,
      scope: {
        type: "environment",
        id: targetEnvId
      },
      workloadId: comp.workloadId,
      componentId: comp.id,
      subView,
      customTitle: null
    };
    this._tabs.push(tab);
    this.activeTabId = tab.id;
    this.updateTabs();
    this.renderCurrentTabWorkspace();
    this.saveSession();
  }
  openWorkloadInNewTab(workloadId) {
    const wl = this.workloads.find(w => w.id === workloadId);
    if (!wl) return;
    const tab = {
      id: `tab-${crypto.randomUUID()}`,
      scope: {
        type: "environment",
        id: wl.environmentId
      },
      workloadId: wl.id,
      componentId: null,
      subView: "overview",
      customTitle: null
    };
    this._tabs.push(tab);
    this.activeTabId = tab.id;
    this.updateTabs();
    this.renderCurrentTabWorkspace();
    this.saveSession();
  }
  openScopeInNewTab(scope) {
    const tab = {
      id: `tab-${crypto.randomUUID()}`,
      scope: {
        ...scope
      },
      workloadId: null,
      componentId: null,
      subView: "overview",
      customTitle: null
    };
    this._tabs.push(tab);
    this.activeTabId = tab.id;
    this.updateTabs();
    this.renderCurrentTabWorkspace();
    this.saveSession();
  }
  showContextMenu(x, y, items) {
    const existing = document.querySelector(".machines-context-menu");
    if (existing) existing.remove();
    const menu = document.createElement("div");
    menu.className = "machines-context-menu";
    menu.style.cssText = `
      position: fixed;
      top: ${Math.min(y, window.innerHeight - 250)}px;
      left: ${Math.min(x, window.innerWidth - 220)}px;
      z-index: 10000;
      background: var(--os-surface-1, #0f172a);
      border: 1px solid var(--os-border-color, rgba(255,255,255,0.15));
      border-radius: var(--os-radius-md, 8px);
      box-shadow: 0 10px 30px color-mix(in srgb, var(--os-shadow-color) 60%, transparent);
      padding: 6px;
      min-width: 190px;
    `;
    for (const item of items) {
      if (item.type === "divider") {
        const div = document.createElement("div");
        div.style.cssText = "height: 1px; background: var(--os-border-color, rgba(255,255,255,0.1)); margin: 4px 2px;";
        menu.appendChild(div);
        continue;
      }
      const row = document.createElement("div");
      row.style.cssText = `
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 6px 10px;
        border-radius: var(--os-radius-xs);
        font-size: 0.8125rem;
        cursor: pointer;
        color: ${item.textClass === "text-danger" ? "#ef4444" : "var(--os-text-primary, #f8fafc)"};
      `;
      row.innerHTML = `<i class="bi ${escapeHtml(item.icon)}"></i> <span>${escapeHtml(item.label)}</span>`;
      row.addEventListener("mouseenter", () => {
        row.style.background = "rgba(99,102,241,0.15)";
      });
      row.addEventListener("mouseleave", () => {
        row.style.background = "transparent";
      });
      row.addEventListener("click", () => {
        menu.remove();
        item.action();
      });
      menu.appendChild(row);
    }
    document.body.appendChild(menu);
    const closeListener = e => {
      if (!menu.contains(e.target)) {
        menu.remove();
        document.removeEventListener("pointerdown", closeListener);
      }
    };
    setTimeout(() => document.addEventListener("pointerdown", closeListener), 10);
  }
  switchView(ViewClass, initCallback, cacheKey = null) {
    if (this.currentViewInstance && typeof this.currentViewInstance.destroy === "function") {
      this.currentViewInstance.destroy();
    }
    this.contentEl.innerHTML = "";
    if (cacheKey && this._cachedViews?.has(cacheKey)) {
      this.currentViewInstance = this._cachedViews.get(cacheKey);
    } else {
      this.currentViewInstance = new ViewClass(this);
      if (cacheKey) {
        if (!this._cachedViews) this._cachedViews = new Map();
        this._cachedViews.set(cacheKey, this.currentViewInstance);
      }
    }
    this.currentViewInstance.mount(this.contentEl);
    initCallback(this.currentViewInstance);
  }

  // Dialog Triggers
  openOverlay(DialogClass, options = {}) {
    const dialogHost = document.createElement("div");
    dialogHost.className = "machines-modal-overlay";
    this.container.appendChild(dialogHost);
    const dialog = new DialogClass({
      app: this,
      appClient: this.appClient,
      container: dialogHost,
      ...options
    });
    dialog.render();
    dialogHost.addEventListener("click", e => {
      if (e.target === dialogHost) {
        dialogHost.remove();
      }
    });
    return dialog;
  }

  // Dialog Triggers
  showCreateEnvironmentDialog() {
    this.openOverlay(MachinesCreateEnvironmentDialog);
  }
  showCreateWorkloadDialog(envId = null) {
    const targetEnvId = envId || this.currentTab?.scope?.id || this.environments[0]?.id;
    this.openOverlay(MachinesCreateWorkloadDialog, {
      environments: this.environments,
      defaultEnvId: targetEnvId
    });
  }
  showCreateBoxDialog(workloadId = null) {
    this.openOverlay(MachinesCreateBoxDialog, { defaultWorkloadId: workloadId });
  }
  async openBoxes(createIfEmpty = true, componentId) {
    if (componentId) {
      const component = this.components.find(c => c.id === componentId && c.box);
      if (!component) return;
      return this.drillIntoComponent(component, "overview");
    }
    const workload = this.workloads.find(w => w.labels?.["io.appmage.boxes"] === "default");
    if (workload) return this.drillIntoWorkload(workload.id);
    const env = this.environments.find(e => e.isDefault);
    if (env) await this.switchScope({ type: "environment", id: env.id });
    if (createIfEmpty) this.showCreateBoxDialog();
  }
  showCreateVmDialog(envId = null, workloadId = null) {
    const targetEnvId = envId || this.currentTab?.scope?.id || this.environments[0]?.id;
    this.openOverlay(MachinesCreateVmDialog, {
      environments: this.environments,
      workloads: this.workloads,
      defaultEnvId: targetEnvId,
      defaultWorkloadId: workloadId
    });
  }
  showCreateContainerDialog(envId = null, workloadId = null) {
    const targetEnvId = envId || this.currentTab?.scope?.id || this.environments[0]?.id;
    this.openOverlay(MachinesCreateContainerDialog, {
      isSystemContainer: false,
      environments: this.environments,
      workloads: this.workloads,
      defaultEnvId: targetEnvId,
      defaultWorkloadId: workloadId
    });
  }
  showCreateSystemContainerDialog(envId = null, workloadId = null) {
    const targetEnvId = envId || this.currentTab?.scope?.id || this.environments[0]?.id;
    this.openOverlay(MachinesCreateSystemContainerDialog, {
      environments: this.environments,
      workloads: this.workloads,
      defaultEnvId: targetEnvId,
      defaultWorkloadId: workloadId
    });
  }
  showPullImageDialog() {
    this.openOverlay(MachinesPullImageDialog);
  }
  showCreateResourceDialog(envId = null, workloadId = null) {
    const targetEnvId = envId || this.currentTab?.scope?.id || this.environments[0]?.id;
    this.openOverlay(MachinesCreateResourceDialog, {
      environments: this.environments,
      workloads: this.workloads,
      defaultEnvId: targetEnvId,
      defaultWorkloadId: workloadId
    });
  }
  showCreateBlueprintDialog() {
    this.openOverlay(MachinesCreateBlueprintDialog);
  }
  showCreateComponentDialog(workloadId = null, envId = null) {
    this.showCreateVmDialog(envId, workloadId);
  }
  showDeployBlueprintDialog(blueprintId = null) {
    const bp = this.blueprints.find(b => b.id === blueprintId) || {
      id: blueprintId,
      name: "Deploy Blueprint"
    };
    const targetEnvId = this.currentTab?.scope?.id || this.environments[0]?.id;
    this.openOverlay(MachinesBlueprintDeployDialog, {
      blueprint: bp,
      environments: this.environments,
      defaultEnvId: targetEnvId
    });
  }

  // ---- shared command executor -----------------------------------------------------------------------------------------------

  /**
   * Run a contract command for a human action and return its result. Human actions are serialized in arrival order (the contract
   * runs one command at a time, so a click that lands while another command is settling waits its turn instead of being dropped).
   * Errors are thrown to the caller, which shows them in its own dialog.
   */
  executeCommand(id, input = {}) {
    const clean = JSON.parse(JSON.stringify(input));
    const turn = (this._humanQueue || Promise.resolve()).then(() => this.executeCommandNow(id, clean));
    this._humanQueue = turn.catch(() => null);
    return turn;
  }
  async executeCommandNow(id, input) {
    const deadline = Date.now() + HUMAN_COMMAND_WAIT_MS;
    for (;;) {
      if (this.destroyed) throw Object.assign(new Error("Machines closed"), {
        code: "CONTRACT_CLOSED"
      });
      try {
        return (await this.applicationContract.execute(id, input)).result;
      } catch (error) {
        if (error.code === "COMMAND_BUSY" && Date.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 25));
          continue;
        }
        throw error;
      }
    }
  }

  /** Like executeCommand, but a failure is shown in an error dialog and returns null instead of throwing into a DOM handler. */
  async runCommand(id, input = {}) {
    try {
      return await this.executeCommand(id, input);
    } catch (error) {
      if (this.destroyed) return null;
      this.log.warn("Machines command failed", {
        commandId: id,
        code: error.code,
        message: error.message
      });
      await this.alertDialog(this.diskRefusal(error) || error.message, {
        title: this.t("Machines"),
        severity: "error",
        icon: "error"
      }).catch(() => {});
      return null;
    }
  }

  /** The words for a stop that was refused to protect a disk (ComponentManager, IncusProvider.keepDisk). */
  diskRefusal(error) {
    if (error.code === "KEEP_DISK_FAILED") return this.t("The VM was not stopped, because its disk would have been deleted and that couldn't be changed. Nothing was deleted. Try again.");
    if (error.code === "THROWAWAY_STOP") return this.t("Stopping would delete a throwaway VM, so nothing was stopped. Open the VM and choose Stop there.");
    return null;
  }

  /** The one destructive-confirmation prompt the views and header use (a native, human-only dialog). */
  confirmDestructive(message, options = {}) {
    return this.destructiveDialog(message, {
      title: this.t(options.title || "Confirm"),
      confirmLabel: this.t(options.confirmLabel || "Delete")
    });
  }

  // ---- operations the views, dialogs and header call (each runs the shared command) -------------------------------------------

  /** Split what the dialogs build into the typed command input: env vars become name/value pairs, auto workload means "no id". */
  componentCommandInput(spec = {}) {
    const {
      environmentVariables,
      asyncProvisioning,
      workloadId,
      security,
      ...rest
    } = spec;
    const input = {
      ...rest
    };
    if (workloadId && workloadId !== "auto" && workloadId !== "__new__") input.workloadId = workloadId;
    if (security) input.security = {
      secureboot: security.secureboot,
      tpm: security.tpm,
      nesting: security.nesting
    };
    if (environmentVariables && Object.keys(environmentVariables).length) input.environment = Object.entries(environmentVariables).map(([name, value]) => ({
      name,
      value: String(value)
    }));
    return input;
  }
  createComponent(spec) {
    return this.executeCommand("machines.component.create", this.componentCommandInput(spec));
  }
  createEnvironment(name, description) {
    return this.executeCommand("machines.environment.create", {
      name,
      description: description || ""
    });
  }
  createWorkload(environmentId, name, description) {
    return this.executeCommand("machines.workload.create", {
      environmentId,
      name,
      description: description || ""
    });
  }
  createResource(params) {
    return this.executeCommand("machines.resource.create", params);
  }
  createBlueprint(blueprint) {
    return this.executeCommand("machines.blueprint.create", {
      blueprint
    });
  }
  deployBlueprint(blueprintId, environmentId) {
    return this.executeCommand("machines.blueprint.deploy", {
      blueprintId,
      environmentId
    });
  }
  pullImage({
    reference,
    type
  }) {
    return this.executeCommand("machines.image.pull", {
      type,
      reference
    });
  }
  async startWorkload(id) {
    return (await this.runCommand("machines.workload.start", {
      id
    })) !== null;
  }
  /** Stopping a throwaway VM erases it, so it is asked about and done as a deletion. True once all of COMPS are gone. */
  async stopThrowaways(comps, message) {
    if (!await this.confirmDestructive(message, { title: "Stop and delete", confirmLabel: "Stop and delete" })) return false;
    for (const comp of comps) if (!await this.deleteComponent(comp.id)) return false;
    return true;
  }
  async stopWorkload(id) {
    const throwaways = (this.components || []).filter(comp => comp.workloadId === id && comp.throwaway);
    if (throwaways.length && !await this.stopThrowaways(throwaways, this.t("Stopping this workload deletes these throwaway VMs and everything in them: {names}. This can't be undone.", { names: throwaways.map(comp => comp.name).join(", ") }))) return false;
    return (await this.runCommand("machines.workload.stop", {
      id
    })) !== null;
  }
  async startComponent(id) {
    return (await this.runCommand("machines.component.start", {
      id
    })) !== null;
  }
  async stopComponent(id) {
    const comp = (this.components || []).find(item => item.id === id);
    if (comp?.throwaway) return this.stopThrowaways([comp], this.t("{name} is a throwaway VM. Stopping it deletes it and everything in it. This can't be undone.", { name: comp.name }));
    return (await this.runCommand("machines.component.stop", {
      id
    })) !== null;
  }
  async restartComponent(id) {
    return (await this.runCommand("machines.component.restart", {
      id
    })) !== null;
  }
  async pauseComponent(id) {
    return (await this.runCommand("machines.component.pause", {
      id
    })) !== null;
  }
  async unpauseComponent(id) {
    return (await this.runCommand("machines.component.unpause", {
      id
    })) !== null;
  }
  // The views and header confirm with the user before calling these destructive operations.
  async resetComponentToClean(id) {
    return (await this.runCommand("machines.component.reset", {
      id,
      confirm: true
    })) !== null;
  }
  async deleteComponent(id) {
    return (await this.runCommand("machines.component.delete", {
      id,
      confirm: true
    })) !== null;
  }
  async deleteWorkload(id) {
    return (await this.runCommand("machines.workload.delete", {
      id,
      confirm: true
    })) !== null;
  }
  async deleteEnvironment(id) {
    return (await this.runCommand("machines.environment.delete", {
      id,
      confirm: true
    })) !== null;
  }
  async deleteResource(id) {
    return (await this.runCommand("machines.resource.delete", {
      id,
      confirm: true
    })) !== null;
  }
  async deleteBlueprint(id) {
    return (await this.runCommand("machines.blueprint.delete", {
      id,
      confirm: true
    })) !== null;
  }
  async deleteImage(type, id) {
    return (await this.runCommand("machines.image.delete", {
      type,
      id,
      confirm: true
    })) !== null;
  }
  async cancelOperation(id) {
    return (await this.runCommand("machines.operation.cancel", {
      id
    })) !== null;
  }
  async exportWorkloadBlueprint(workload) {
    return (await this.runCommand("machines.workload.blueprint.save", {
      id: workload.id
    })) !== null;
  }
  async updateComponentHardware(id, hardware) {
    return this.executeCommand("machines.component.hardware.update", {
      id,
      ...hardware
    });
  }
  async updateEnvironmentPolicies(id, policies) {
    return this.executeCommand("machines.environment.policies.update", {
      id,
      policies
    });
  }

  /** The PTY session id the terminal view holds for a component, or null when it is not connected. */
  terminalSessionFor(componentId) {
    const cached = this._cachedViews?.get?.(`term:${componentId}`);
    const current = this.currentViewInstance?.component?.id === componentId ? this.currentViewInstance : null;
    return (cached?.session?.id || current?.session?.id) ?? null;
  }
  openBlueprintsView() {
    this.switchScope({
      type: "blueprints",
      id: null
    });
  }
  destroy() {
    this._machinesListeners.clear();
    this.header?.destroy?.();
    this.header = null;
    if (this._reloadTimer) {
      clearTimeout(this._reloadTimer);
      this._reloadTimer = null;
    }
    if (this._machinesEventSocket && this._machinesEventHandler) {
      try {
        this._machinesEventSocket.off?.("app:open-tab", this._boxesLink);
        this._machinesEventSocket.off?.("boxes-changed", this._boxChanged);
        this._machinesEventSocket.off?.("machines:event", this._machinesEventHandler);
      } catch {/* socket already gone */}
    }
    this._machinesEventSocket = null;
    this._machinesEventHandler = null;
    if (this.currentViewInstance && typeof this.currentViewInstance.destroy === "function") {
      this.currentViewInstance.destroy();
    }
    super.destroy();
  }
}
