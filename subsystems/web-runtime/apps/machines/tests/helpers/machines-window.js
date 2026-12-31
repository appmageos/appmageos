import { constructMachines } from "./construct-machines.js";

/**
 * The real Machines window and its commands on services that answer from memory: DB holds the collections, HANDLERS answers any
 * other call ("MachinesComponentRpc.start": params => …). Every call is kept in `calls`, every message box in `alerts`.
 */
export async function machinesWindow({ db = {}, handlers = {}, t = text => text } = {}) {
  const store = { environments: [{ id: "env", name: "Default", isDefault: true }], workloads: [], components: [], blueprints: [], resources: [], operations: [], images: [], ...db };
  const lists = { MachinesEnvironmentRpc: "environments", MachinesWorkloadRpc: "workloads", MachinesComponentRpc: "components", MachinesBlueprintRpc: "blueprints", MachinesResourceRpc: "resources", MachinesOperationRpc: "operations", MachinesImageRpc: "images" };
  const calls = [], alerts = [];
  const app = constructMachines();
  Object.assign(app, {
    destroyed: false, ...Object.fromEntries(Object.keys(store).map(kind => [kind, []])), loadState: { status: "loading", errors: {} }, searchQuery: "", _pendingReloads: new Set(), _reloadTimer: null, _shellRendered: true,
    _tabs: [{ id: "tab-1", scope: { type: "launchpad", id: null }, workloadId: null, componentId: null, subView: "launchpad", customTitle: null }], activeTabId: "tab-1",
    contentEl: {}, container: { querySelector: () => null, appendChild() {} }, statusStrip: { setOperations() {} }, sidebar: { setEnvironments() {} },
    t, log: { warn() {}, error() {}, debug() {}, info() {} }, updateTabs() {}, renderCurrentTabWorkspace() {}, saveSession() {},
    async alertDialog(message) { alerts.push(message); }, async destructiveDialog() { return true; },
    rpc: async (method, params) => {
      calls.push([method, params]);
      const [service, name] = method.split(".");
      const answer = handlers[method] ? await handlers[method](params, store) : method === "MachinesImageRpc.list" ? { images: store.images, unread: [] } : name === "list" && lists[service] ? store[lists[service]] : undefined;
      if (answer === undefined && !handlers[method]) throw new Error(`unexpected rpc ${method}`);
      return JSON.parse(JSON.stringify(answer ?? null));
    }
  });
  app.uiController = null;
  app.initializeCapabilities();
  app.markCapabilitiesReady();
  await app.machineReload();
  return { app, db: store, calls, alerts, run: (id, input = {}) => app.applicationContract.execute(id, input), read: (id, input = {}) => app.applicationContract.read(id, input).value };
}
