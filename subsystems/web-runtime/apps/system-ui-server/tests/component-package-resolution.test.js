import test from "node:test";
import assert from "node:assert/strict";
import {resolveComponentModuleUrl, isHostedAppComponent} from "../src/client/core/ApplicationComponents.js";

test("Shell-owned contributions preserve host construction while independent app contributions remain deferred", () => {
  const own = { kind: "shell", entrypoints: [], contributions: [{ kind: "component", id: "panel", host: "shell:system_overlay", entry: { component: "OwnPanel", componentUrl: "/app-packages/desktop-shell/src/client/components/OwnPanel.js" } }] };
  assert.equal(resolveComponentModuleUrl("OwnPanel", null, [own]), own.contributions[0].entry.componentUrl);
  assert.equal(isHostedAppComponent("OwnPanel", "shell:system_overlay", [own]), false);
  assert.equal(isHostedAppComponent("OwnPanel", "shell:system_overlay", [{ ...own, kind: "app" }]), true);
  assert.equal(resolveComponentModuleUrl("OsDesktopRoot"), "/app-packages/desktop-shell/src/client/components/desktop/OsDesktopRoot.js");
  assert.equal(resolveComponentModuleUrl("ClockApplet"), "/app-packages/desktop-shell/src/client/components/applets/ClockApplet.js");
});
import { OsSystemOverlay } from "../../desktop-shell/src/client/components/overlays/OsSystemOverlay.js";

test("App-owned contributions resolve in the same namespace and preserve ambiguity refusal", () => {
  const contribution = url => ({ entrypoints: [], contributions: [{ kind: "component", id: "panel", entry: { component: "Panel", componentUrl: url } }] });
  assert.equal(resolveComponentModuleUrl("Panel", null, [contribution("/app-packages/browser/src/client/components/Panel.js")]), "/app-packages/browser/src/client/components/Panel.js");
  assert.throws(() => resolveComponentModuleUrl("Panel", null, [contribution("/a.js"), { entrypoints: [{ component: "Panel", componentUrl: "/b.js" }] }]), /AMBIGUOUS_COMPONENT_MODULE/);
});

test("Hosted app components are identified from manifests and mounted only on demand", async () => {
  const catalog = [{ entrypoints: [], contributions: [{ kind: "component", host: "shell:system_overlay", entry: { component: "Panel" } }] }];
  assert.equal(isHostedAppComponent("Panel", "shell:system_overlay", catalog), true);
  assert.equal(isHostedAppComponent("Panel", "shell:another", catalog), false);
  const host = Object.create(OsSystemOverlay.prototype), target = { requestId: "owned", generation: 1 };
  let mounts = 0, closeTarget;
  Object.assign(host, { instances: {}, containers: { browser_panel: {} }, _componentSpecs: { browser_panel: { type: "Panel", name: "browser-panel" } },
    closeActiveSurface(expected) { closeTarget = expected; },
    async createManagedComponent(_type, _container, config) { mounts++; return { config }; } });
  const component = await host.createOverlayComponent("browser_panel");
  assert.equal(mounts, 1); assert.equal(await host.createOverlayComponent("browser_panel"), component);
  component.config.requestClose(target); assert.equal(closeTarget, target);
});

test("A deferred overlay component cannot survive its host closing during load", async () => {
  const host = Object.create(OsSystemOverlay.prototype);
  let finish, destroyed = false;
  Object.assign(host, { instances: {}, containers: { browser_panel: {} }, _componentSpecs: { browser_panel: { type: "Panel" } },
    createManagedComponent: () => new Promise(resolve => { finish = resolve; }) });
  const pending = host.createOverlayComponent("browser_panel");
  host._componentDisposed = true; finish({ destroy() { destroyed = true; } });
  await assert.rejects(pending, { code: "CONTRACT_CLOSED" }); assert.equal(destroyed, true); assert.equal(host.instances.browser_panel, undefined);
});

test("root layout resolves the owning generated manifest without a duplicate module path",()=> {
  assert.equal(resolveComponentModuleUrl("OsCalendarApp"),"/app-packages/calendar/src/client/components/OsCalendarApp.js");
  assert.equal(resolveComponentModuleUrl("OSThemeSelector"),"/components/OSThemeSelector.js");
  assert.equal(resolveComponentModuleUrl("Child", "file:///package/components/Child.js"),"file:///package/components/Child.js");
});
test("same component export in two packages requires an explicit module, never newest wins",()=> {
  const entry=componentUrl=>({entrypoints:[{component:"App",componentUrl}]});
  assert.throws(()=>resolveComponentModuleUrl("App",null,[entry("/a/App.js"),entry("/b/App.js")]),/AMBIGUOUS_COMPONENT_MODULE/);
  assert.equal(resolveComponentModuleUrl("App",null,[entry("/a/App.js"),entry("/a/App.js")]),"/a/App.js");
});
