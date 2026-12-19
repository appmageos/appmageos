// Shared native UI hosting primitives; no desktop app or renderer import.
export { OsWindowManager } from "../../apps/system-ui-server/src/client/components/OsWindowManager.js";
export { installUiController } from "../../apps/system-ui-server/src/client/core/UiController.js";
export { isHostedAppComponent } from "../../apps/system-ui-server/src/client/core/ApplicationComponents.js";
export { placeEdgeMenu } from "../../apps/system-ui-server/src/client/core/ShellGeometry.js";
export { overlayBus, OverlayBus } from "../../apps/system-ui-server/src/client/core/OverlayBus.js";
export { savePageCopy } from "../../apps/system-ui-server/src/client/core/savePageCopy.js";
export { timeSurfaceOpen, openTimings } from "../../apps/system-ui-server/src/client/core/OpenTiming.js";
