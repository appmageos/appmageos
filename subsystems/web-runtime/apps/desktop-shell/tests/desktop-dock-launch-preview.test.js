import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { OsDesktopDock } from "../src/client/components/panel/OsDesktopDock.js";

// Reported 2026-12-16 (a test VM, 125%): opening the Browser from the dock for the first time
// flashed a picture below its icon, past the panel's bottom edge. Since the Browser runs in its own
// process its windows are compositor windows, so its icon gets the hover window preview (a card with
// a live mirror of the window). The pointer that clicked the icon was still on it when the window
// appeared; the launch bounce moved the icon off it and back, the dock took that as a fresh hover
// and opened the card over the window it had just opened.

const BROWSER = { id: "org.appmage.Browser", name: "Web Browser", icon: "appmage-browser" };
const quiet = { info() {}, warn() {}, debug() {}, error() {} };
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

/** The few DOM pieces the dock's reconcile uses: class/attribute selectors, children, events. */
class FakeElement {
  constructor(tag = "div") {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.parent = null;
    this.dataset = {};
    this.attributes = {};
    this.listeners = {};
    this.className = "";
    const owner = this;
    this.classList = {
      add: (...names) => { owner.className = [...new Set([...owner.classes(), ...names])].join(" "); },
      remove: (...names) => { owner.className = owner.classes().filter(name => !names.includes(name)).join(" "); },
      contains: name => owner.classes().includes(name)
    };
  }
  classes() { return this.className.split(/\s+/u).filter(Boolean); }
  setAttribute(name, value) {
    this.attributes[name] = String(value);
    if (name.startsWith("data-")) this.dataset[name.slice(5).replace(/-([a-z])/gu, (_m, c) => c.toUpperCase())] = String(value);
  }
  getAttribute(name) { return this.attributes[name] ?? null; }
  appendChild(child) { child.remove(); child.parent = this; this.children.push(child); return child; }
  insertBefore(child, before) {
    child.remove();
    child.parent = this;
    const index = before ? this.children.indexOf(before) : -1;
    if (index < 0) this.children.push(child); else this.children.splice(index, 0, child);
    return child;
  }
  remove() {
    if (!this.parent) return;
    this.parent.children = this.parent.children.filter(child => child !== this);
    this.parent = null;
  }
  addEventListener(type, handler) { (this.listeners[type] ||= []).push(handler); }
  async fire(type) { await Promise.all((this.listeners[type] || []).map(handler => handler({ type, preventDefault() {}, stopPropagation() {} }))); }
  descendants() { return this.children.flatMap(child => [child, ...child.descendants()]); }
  matches(selector) {
    return selector.split(",").map(part => part.trim()).some(part => {
      const classes = [...part.replace(/\[[^\]]*\]/gu, "").matchAll(/\.([\w-]+)/gu)].map(m => m[1]);
      const attrs = [...part.matchAll(/\[([\w-]+)(?:='([^']*)')?\]/gu)];
      return classes.every(name => this.classList.contains(name)) && attrs.every(([, name, value]) => {
        const actual = this.getAttribute(name) ?? (name.startsWith("data-") ? this.dataset[name.slice(5).replace(/-([a-z])/gu, (_m, c) => c.toUpperCase())] : undefined);
        return value === undefined ? actual !== undefined : actual === value;
      });
    });
  }
  querySelectorAll(selector) { return this.descendants().filter(el => el.matches(selector)); }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
}

function fixture() {
  globalThis.window = new EventTarget();
  globalThis.document = { createElement: tag => new FakeElement(tag), querySelector: () => null };
  globalThis.localStorage = { removeItem() {}, getItem: () => null, setItem() {} };
  const dock = new FakeElement("div");
  const owner = Object.create(OsDesktopDock.prototype);
  Object.defineProperty(owner, "log", { value: quiet });
  Object.assign(owner, {
    runningStates: {}, launchingAppIds: new Set(), previewHoldAppId: null, allApps: [BROWSER], pinnedApps: [BROWSER],
    element: dock, previews: [], launches: []
  });
  owner.t = text => text;
  owner.renderAppIcon = () => "";
  owner.button = (className, _html, onClick) => {
    const btn = new FakeElement("button");
    btn.className = className;
    btn.click = () => onClick();
    return btn;
  };
  owner.showHoverPreviews = (_btn, windows, app) => { owner.previews.push({ appId: app.id, windows: windows.length }); };
  owner.rpc = async (method, payload) => {
    if (method === "DesktopAppRegistryRpc.launchApp") {
      owner.launches.push(payload.id);
      return { success: true, mode: "process", id: payload.id };
    }
    return null;
  };
  // What the dock's render() does with this event: the icon is starting.
  window.addEventListener("desktop-app-launching", event => owner.launchingAppIds.add(event.detail.id));
  owner.reconcileDockItems(dock);
  const icon = dock.querySelector(`.os-dock-icon[data-app-id='${BROWSER.id}']`);
  const windowOpened = () => owner.reconcileCompositorWindowsFromData(dock, [
    { id: "7", appId: BROWSER.id, nativeAppId: BROWSER.id, launchMode: "native", active: true, title: "Web Browser" }
  ]);
  return { owner, dock, icon, windowOpened };
}

test("the click that opens an app's first window does not open a preview over that window", async () => {
  const { owner, icon, windowOpened } = fixture();
  assert.ok(icon, "the Browser has a dock icon");
  await icon.fire("mouseenter"); // nothing open yet: no preview
  icon.click();
  await wait(0);
  assert.deepEqual(owner.launches, [BROWSER.id]);
  assert.ok(owner.launchingAppIds.has(BROWSER.id), "the app is starting");
  await icon.fire("mouseleave"); // the bounce lifts the icon from under the pointer
  windowOpened();
  assert.ok(!owner.launchingAppIds.has(BROWSER.id), "the window ends the launch");
  await icon.fire("mouseenter"); // ...and drops it back under the same pointer
  await wait(420);
  assert.deepEqual(owner.previews, [], "no card over the window the click just opened");

  // A real hover afterwards still shows the window's preview.
  await icon.fire("mouseleave");
  await icon.fire("mouseenter");
  await wait(420);
  assert.deepEqual(owner.previews, [{ appId: BROWSER.id, windows: 1 }]);
});

test("a click during the hover delay does not let the pending preview open", async () => {
  const { owner, icon, windowOpened } = fixture();
  windowOpened();
  owner.runningStates[BROWSER.id].active = false;
  await icon.fire("mouseenter");
  icon.click(); // raises the window before the 350 ms hover delay ran out
  await wait(420);
  assert.deepEqual(owner.previews, [], "the card does not open over the window just raised");
  await icon.fire("mouseleave");
  await icon.fire("mouseenter");
  await wait(420);
  assert.equal(owner.previews.length, 1, "the next hover shows it");
});

test("the launch bounce moves the picture, not the icon's hit area", async () => {
  const css = await readFile(new URL("../../system-ui-server/src/client/assets/theme-ux.css", import.meta.url), "utf8");
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*animation:\s*os-ux-dock-bounce[^{}]*)\}/gu)].map(m => m[1].trim());
  assert.ok(rules.length > 0, "a bounce rule exists");
  for (const selector of rules) {
    assert.match(selector, /\.is-launching\s+\.dock-icon-image$/u, `bounce animates the image only: ${selector}`);
  }
  // A dock on the top edge bounces down, into its own bar, not up off the screen.
  assert.match(css, /\.os-dock\.dock-pos-top\s+\.os-dock-icon\.is-launching\s+\.dock-icon-image\s*\{[^}]*--os-ux-dock-bounce-lift:\s*10px/u);
});

test("no theme bounces a launching icon unless it asks for the bounce", async () => {
  for (const name of ["themes.css", "theme-ux.css"]) {
    const css = await readFile(new URL(`../../system-ui-server/src/client/assets/${name}`, import.meta.url), "utf8");
    for (const [, selector, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/gu)) {
      if (!/\.is-launching/u.test(selector) || !/animation:\s*(?!none)/u.test(body)) continue;
      assert.match(selector.trim(), /^:root\[data-dock-bounce="true"\]/u, `${name}: ${selector.trim()} bounces for every theme`);
    }
  }
});

// 2026-12-16 at 125%: the panel page is 1814 CSS px across a 1536 logical px output (and the system
// overlay the same), so a dock anchor sent in panel CSS px put the card off its icon.
test("the preview card is anchored in logical pixels and centred on its icon", async () => {
  const { OsWindowPreview } = await import("../src/client/components/overlays/OsWindowPreview.js");
  const k = 1814 / 1536;
  globalThis.window = Object.assign(new EventTarget(), { innerWidth: 1814, innerHeight: 56, screen: { width: 1536, height: 864 } });
  globalThis.document = { querySelector: () => null };
  const dock = Object.create(OsDesktopDock.prototype);
  Object.defineProperty(dock, "log", { value: quiet });
  dock.panelContext = { position: "top" };
  let request = null;
  dock.rpc = async (method, payload) => { if (method === "DesktopWindowRpc.openTransientSurface") request = payload; return {}; };
  const icon = { getBoundingClientRect: () => ({ left: 748, top: 0, width: 48, height: 47 }) };
  await dock.showHoverPreviews(icon, [{ id: "7", title: "Web Browser" }], BROWSER);
  assert.ok(Math.abs(request.anchor.x - 748 / k) <= 1, `anchor x in logical px: ${request.anchor.x}`);
  assert.ok(Math.abs(request.anchor.width - 48 / k) <= 1);

  const card = Object.create(OsWindowPreview.prototype);
  window.innerWidth = 1814; window.innerHeight = 1000;
  card.readViewportGeometry = () => ({ insets: { top: 40, left: 0 } });
  card.readViewportScale = () => ({ devicePixelRatio: 1.693, cssPerLogical: k });
  card.registerRegion = () => {};
  card.request = { resolvedAnchor: request.anchor, props: { edge: "top" } };
  card.element = { style: {}, dataset: {}, getBoundingClientRect: () => ({ width: 300, height: 200 }) };
  card.place();
  const left = parseFloat(card.element.style.left);
  // The icon's centre on the overlay page: its panel CSS centre, as both pages share this CSS pixel here.
  assert.ok(Math.abs(left + 150 - (748 + 24)) <= 2, `card centred on the icon: left ${left}`);
});

test("the dock's menu opens without the icon's preview over it, open or still waiting", async () => {
  const { owner, icon, windowOpened } = fixture();
  windowOpened();
  const menus = [], closed = [];
  owner.showDockContextMenu = (_x, _y, app) => menus.push(app.id);
  owner.hideHoverPreviews = () => closed.push(true);
  await icon.fire("mouseenter");
  await icon.fire("contextmenu"); // before the 350 ms hover delay ran out
  await wait(420);
  assert.deepEqual([owner.previews.length, closed.length, menus.length], [0, 1, 1]);
  await icon.fire("mouseleave");
  await icon.fire("mouseenter");
  await wait(420);
  assert.equal(owner.previews.length, 1, "the next hover shows it");
});
