// Address-bar suggestions open under the address field, aligned with it.
// Live at 125% on the default VM: the Browser in its own process has devicePixelRatio 2
// (1 CSS px = 1 logical px) and the system overlay 1.693 (1 CSS px = 0.847 logical px).
// The anchor was passed through in the Browser's CSS pixels, so the list landed 13 px too
// high over the typed text, 26 px to the left and 15% too narrow.
import test from "node:test";
import assert from "node:assert/strict";

import DesktopWindowService from "../../system-ui-server/src/server/services/DesktopWindowService.js";
import { TransientSurfaceClient } from "../../system-ui-server/src/client/components/transient/TransientSurfaceClient.js";

// The measured geometry from that screenshot (1920x1080 physical, output scale 1.25).
const OUTPUT_SCALE = 1.25;
const LOGICAL_WIDTH = 1536;
const OVERLAY = { innerWidth: 1814, devicePixelRatio: 1.6933333 };
const PANEL = 48; // logical, the overlay starts below it
const BROWSER_WINDOW = { x: 0, y: 49 }; // logical, compositor
const OMNIBOX = { x: 134, y: 46, width: 1234.625, height: 32 }; // Browser CSS px (devicePixelRatio 2)

function serviceFixture() {
  const emitted = [];
  const target = { emit: (name, payload) => emitted.push({ name, payload }) };
  const service = Object.create(DesktopWindowService.prototype);
  Object.assign(service, {
    transientGeneration: 0,
    activeTransientByLane: new Map(),
    trackedTransientSockets: new WeakSet(),
    log: { info() {}, debug() {}, warn() {} },
    transientTarget: () => target,
    listAvailableApps: async () => []
  });
  const socket = { id: "overlay", on() {} };
  service.appServer = {
    io: { emit() {}, sockets: { sockets: new Map([[socket.id, socket]]) } },
    getService: async () => ({
      refresh: async () => ({ targets: [{ output: "Virtual-1", windows: [{
        appId: "org.appmage.Browser", title: "New Tab | browser-1 - AppMageOS - org.appmage.Browser",
        ...BROWSER_WINDOW, width: LOGICAL_WIDTH, height: 1000
      }] }] })
    })
  };
  return { service, socket, emitted };
}

// Overlay CSS px -> physical screen px.
const overlayToPhysical = { x: value => value * (LOGICAL_WIDTH / OVERLAY.innerWidth) * OUTPUT_SCALE, y: value => (value * (LOGICAL_WIDTH / OVERLAY.innerWidth) + PANEL) * OUTPUT_SCALE };

test("suggestions anchor is converted from the Browser's CSS pixels into the overlay's", async () => {
  const { service, socket, emitted } = serviceFixture();
  service.registerTransientSurfaceHost(socket, {
    role: "system_overlay",
    viewportInsets: { top: PANEL, bottom: 0, left: 0, right: 0 },
    viewportScale: { devicePixelRatio: OVERLAY.devicePixelRatio, cssPerLogical: OVERLAY.innerWidth / LOGICAL_WIDTH }
  });
  const prior = globalThis.window;
  globalThis.window = { devicePixelRatio: 2 };
  let request;
  try {
    request = TransientSurfaceClient.withSourceScale({
      component: "browser_panel", lane: "interactive", placement: "bottom-start",
      source: { appId: "org.appmage.Browser", windowInstanceId: "browser-1", coordinateSpace: "window" },
      anchor: OMNIBOX, props: { kind: "omnibox", items: [] }
    });
  } finally { globalThis.window = prior; }
  assert.equal(request.source.devicePixelRatio, 2);
  await service.openTransientSurface(request);
  const anchor = emitted.find(item => item.name === "transient-surface-open").payload.resolvedAnchor;

  // The omnibox on screen: x 168..1712, bottom edge 158 (physical px).
  const left = overlayToPhysical.x(anchor.x);
  const right = overlayToPhysical.x(anchor.x + anchor.width);
  const bottom = overlayToPhysical.y(anchor.y + anchor.height);
  assert.ok(Math.abs(left - 167.5) < 1.5, `left edge ${left} is the omnibox's`);
  assert.ok(Math.abs(right - 1710.8) < 1.5, `right edge ${right} is the omnibox's`);
  assert.ok(Math.abs(bottom - (BROWSER_WINDOW.y + (OMNIBOX.y + OMNIBOX.height)) * OUTPUT_SCALE) < 1.5, `bottom ${bottom} is the omnibox's`);
});

test("a page with the overlay's own pixel size, or a host that reported none, keeps the 1:1 placement", async () => {
  const { service, socket, emitted } = serviceFixture();
  service.registerTransientSurfaceHost(socket, { role: "system_overlay", viewportInsets: { top: PANEL, bottom: 0, left: 0, right: 0 } });
  await service.openTransientSurface({
    component: "browser_panel", placement: "bottom-start",
    source: { appId: "org.appmage.Browser", windowInstanceId: "browser-1", coordinateSpace: "window", devicePixelRatio: 2 },
    anchor: OMNIBOX, props: { kind: "omnibox" }
  });
  const anchor = emitted.at(-1).payload.resolvedAnchor;
  assert.deepEqual(anchor, { x: OMNIBOX.x, y: BROWSER_WINDOW.y - PANEL + OMNIBOX.y, width: OMNIBOX.width, height: OMNIBOX.height });
});
