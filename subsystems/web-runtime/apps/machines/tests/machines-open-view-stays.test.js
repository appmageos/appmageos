// Any machine's news made the open tab anew: a VM's screen dropped and connected again, typed hardware values were lost, and the
// Images page read its own answer as news and loaded for ever. The open view now gets the new data in place.
import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { MachinesConsoleView } from "../src/client/components/console/MachinesConsoleView.js";
import { MachinesLogsView } from "../src/client/components/console/MachinesLogsView.js";
import { MachinesMetricsView } from "../src/client/components/console/MachinesMetricsView.js";
import { MachinesTerminalView } from "../src/client/components/console/MachinesTerminalView.js";
import { MachinesEnvironmentView } from "../src/client/components/views/MachinesEnvironmentView.js";
import { constructMachines } from "./helpers/construct-machines.js";
import { formDom } from "./helpers/form-dom.js";

const vm = (id = "a", health = "running", extra = {}) => ({ id, name: id, workloadId: "w", environmentId: "e", runtimeType: "incus-vm", hardware: { cpu: { cores: 2 } }, live: { health }, ...extra });

describe("the open view stays through news about machines", () => {
  const before = { document: globalThis.document, window: globalThis.window, ResizeObserver: globalThis.ResizeObserver };
  let dom;
  beforeEach(() => { dom = formDom(); globalThis.document = dom.document; globalThis.window = { addEventListener() {}, removeEventListener() {} }; });
  afterEach(() => { Object.assign(globalThis, before); });

  const app = (tab, components = [vm("a"), vm("b")]) => {
    const machines = constructMachines();
    const calls = [];
    Object.assign(machines, {
      container: dom.container, contentEl: dom.document.createElement("div"), _shellRendered: true, header: null, sidebar: null, statusStrip: null, components, images: [],
      environments: [{ id: "e", name: "Default", isDefault: true }], workloads: [{ id: "w", name: "one", environmentId: "e" }],
      loadState: { status: "ready", errors: {} }, _tabs: [{ id: "t", scope: { type: "environment", id: "e" }, workloadId: "w", componentId: null, subView: "overview", ...tab }], activeTabId: "t",
      updateTabs() {}, machineNotify() {}, t: (text) => text, rpc: async (method) => { calls.push(method); return method === "MachinesImageRpc.list" ? { images: [], unread: [] } : []; }
    });
    machines.renderCurrentTabWorkspace();
    return { machines, calls, view: () => machines.currentViewInstance, news: (componentId, currentHealth) => machines.handleMachinesEvent({ type: "component.state.changed", componentId, payload: { currentHealth } }) };
  };

  test("a VM's screen is not dropped by another machine's news, and comes back when its own machine does", () => {
    const connect = MachinesConsoleView.prototype.connect;
    let connects = 0;
    MachinesConsoleView.prototype.connect = async function () { connects += 1; };
    try {
      const { view, news } = app({ componentId: "a", subView: "display" });
      const screen = view();
      news("b", "stopped");
      news("a", "unknown");
      news("a", "running");
      expect(view()).toBe(screen);
      expect(connects).toBe(1);
      news("a", "stopped");
      expect(connects).toBe(1);
      news("a", "running");
      expect(connects).toBe(2);
    } finally { MachinesConsoleView.prototype.connect = connect; }
  });

  test("the Images page reads its images once, not again for its own answer", async () => {
    const { calls, view } = app({ scope: { type: "images", id: null }, workloadId: null });
    const page = view();
    for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls.filter((method) => method === "MachinesImageRpc.list").length).toBe(1);
    expect(calls.length).toBeLessThanOrEqual(3);   // the storage above the list: once empty, once with the list
    expect(view()).toBe(page);
  });

  test("going to another place still makes a new view", () => {
    const { machines, view } = app({});
    const first = view();
    expect(first).toBeInstanceOf(MachinesEnvironmentView);
    machines.currentTab.workloadId = null;
    machines.renderCurrentTabWorkspace();
    expect(view()).not.toBe(first);
  });

  test("what is typed in the hardware form stays, also when the machine's state changes", () => {
    const view = new MachinesMetricsView({ t: (text) => text, rpc: async () => ({}) }, { showCapabilityBar: false });
    view.startPolling = () => {};
    view.mount(dom.container);
    view.setComponent(vm());
    const cpu = () => dom.container.querySelector("#comp-hw-cpu");
    cpu().value = "8";
    cpu().focus();
    view.setComponent(vm());
    expect(cpu().value).toBe("8");
    view.setComponent(vm("a", "stopped"));
    expect(cpu().value).toBe("8");
    expect(dom.document.activeElement).toBe(cpu());
    view.setComponent(vm("b"));
    expect(cpu().value).toBe("2");
  });

  test("the logs keep their filter and are read again only when the machine's state changed, also while a read is on its way", async () => {
    let reads = 0;
    const view = new MachinesLogsView({ t: (text) => text, refusal: (error) => error.message, rpc: async () => { reads += 1; return ""; } });
    view.mount(dom.container);
    view.setComponent(vm());
    const search = dom.container.querySelector(".machines-log-search");
    view.setComponent(vm());
    expect(reads).toBe(1);
    view.setComponent(vm("a", "stopped"));
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(reads).toBe(2);
    clearInterval(view.pollTimer);
    expect(dom.container.querySelector(".machines-log-search")).toBe(search);
  });

  test("a terminal whose machine goes off says so, and one the person ended is not started again by news", () => {
    const view = new MachinesTerminalView({ t: (text) => text });
    let draws = 0;
    view.render = function () { draws += 1; this._shownRunning = this.component.live.health === "running"; };
    view.setComponent(vm());
    view.setComponent(vm());
    expect(draws).toBe(1); // no session: it ended, or is still being made
    view.setComponent(vm("a", "stopped"));
    expect(draws).toBe(2);
    view.setComponent(vm());
    expect(draws).toBe(3);
  });
});
