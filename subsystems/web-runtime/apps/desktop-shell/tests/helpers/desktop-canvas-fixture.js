import { OsDesktopCanvas } from "../../src/client/components/desktop/OsDesktopCanvas.js";

// Use the real constructor/helper fields. Only the host's browser-backed layout
// bootstrap is replaced; tests supply their owned records and RPC transport.
class CanvasFixture extends OsDesktopCanvas {
  loadLayout() { return { widgets: [], positions: {}, groups: [], launchers: [] }; }
}

export function createCanvasFixture(properties = {}) {
  return Object.assign(new CanvasFixture({}), properties);
}
