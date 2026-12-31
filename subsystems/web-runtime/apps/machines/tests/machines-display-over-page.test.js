// A machine's picture lies over the page. On the whole screen it covered the bar, so nobody found the way back, and in a
// window it covered the bar's menu, so nothing in that menu could be seen or clicked.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { SurfaceHostController } from "../../system-ui-server/src/client/components/SurfaceHostController.js";
import { MachinesCapabilityBar } from "../src/client/components/console/MachinesCapabilityBar.js";
import { MachinesConsoleView } from "../src/client/components/console/MachinesConsoleView.js";
import { formDom } from "./helpers/form-dom.js";

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const NAMES = ["document", "window", "MutationObserver", "ResizeObserver", "IntersectionObserver", "requestAnimationFrame", "getComputedStyle"];

describe("what the page shows over a machine's picture can be used", () => {
  const before = Object.fromEntries(NAMES.map((name) => [name, globalThis[name]]));
  let dom;
  beforeEach(() => { dom = formDom(); globalThis.document = dom.document; globalThis.window = {}; });
  afterEach(() => { Object.assign(globalThis, before); });

  test("on the whole screen the page keeps the top edge, and the picture moves down below the bar while it shows", () => {
    const view = new MachinesConsoleView({ t: (text) => text, rpc: async () => ({}) }), told = [];
    view.viewportEl = { style: {} };
    view.surfaceHostController = { scheduleGeometrySync: () => told.push({ ...view.viewportEl.style }) };
    const classes = new Set(), bar = new MachinesCapabilityBar(view.host, { onShown: () => view.placePicture() });
    bar.container = { offsetHeight: 49, classList: { contains: (name) => classes.has(name), toggle: (name, on) => (on ? classes.add(name) : classes.delete(name)) }, remove() {} };
    view.capabilityBar = bar;
    bar.isFullscreen = true;
    globalThis.document = { fullscreenElement: {}, removeEventListener() {} };

    view.placePicture();
    expect(told.at(-1)).toEqual({ marginTop: "3px", top: "" });
    bar._onMouseMove({ clientY: 1 });
    expect(told.at(-1)).toEqual({ marginTop: "3px", top: "46px" }); // moved, not made smaller: the guest keeps its size
    bar._onMouseMove({ clientY: 200 });
    expect(told.at(-1)).toEqual({ marginTop: "3px", top: "" });
    view.isPinned = bar.isPinned = true;
    bar._onMouseMove({ clientY: 200 });
    expect(told.at(-1)).toEqual({ marginTop: "49px", top: "" });
    globalThis.document.fullscreenElement = null; bar.isFullscreen = false;
    view.placePicture();
    expect(told.at(-1)).toEqual({ marginTop: "", top: "" });
    bar.destroy();
  });

  test("a menu over the picture hides it until the menu is gone; the window's rim and what takes no mouse don't", async () => {
    let look, over = null;
    const sent = [], slot = { style: {}, addEventListener() {}, removeEventListener() {}, contains: (one) => one === slot, getBoundingClientRect: () => ({ left: 0, top: 80, right: 1000, bottom: 700, width: 1000, height: 620 }) };
    const page = { contains: () => true }, menu = { contains: () => false };
    class Watch { observe() {} disconnect() {} }
    Object.assign(globalThis, { ResizeObserver: Watch, IntersectionObserver: Watch, requestAnimationFrame: (run) => run(), MutationObserver: class extends Watch { constructor(run) { super(); look = run; } } });
    globalThis.document = { body: {}, elementFromPoint: (x, y) => (over?.(x, y) ? menu : (x + y) % 2 ? slot : page) };
    const controller = new SurfaceHostController({ rpcClient: { call: async (method, input) => { if (method.endsWith("updateSlot")) sent.push(input.visible); } } }, { slotId: "s" });
    controller.mount(slot);
    const now = async () => { look(); await wait(90); return sent.at(-1); };

    expect(await now()).toBe(true);
    over = (x, y) => x > 700 && x < 900 && y < 280; // a menu
    expect(await now()).toBe(false);
    controller.syncGeometry(true);
    expect(sent.at(-1)).toBe(false); // a resize doesn't bring it back early
    over = (x) => x < 8;             // the handle to resize the window
    expect(await now()).toBe(true);
    await controller.destroy();
  });
});
