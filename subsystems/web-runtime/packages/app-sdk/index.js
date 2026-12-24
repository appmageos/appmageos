// Node/test entry: the same shared implementations used by the browser entry.
export { ComponentBase } from "../../apps/system-ui-server/src/client/core/ComponentBase.js";
export { DesktopComponentBase } from "../../apps/system-ui-server/src/client/components/DesktopComponentBase.js";
export { OsWindowManager } from "../../apps/system-ui-server/src/client/components/OsWindowManager.js";
export { OsAppShellBase } from "../../apps/system-ui-server/src/client/components/app-shell/OsAppShellBase.js";
export { command, state } from "../../apps/system-ui-server/src/client/core/ComponentCapabilities.js";
export { contractError } from "../../apps/system-ui-server/src/client/core/ApplicationContract.js";
export { escapeHtml, renderUntrusted, remoteImageHtml, ownPicture, loadSanitizer, loadUntrustedRenderer, safeLink } from "../../apps/system-ui-server/src/client/core/Security.js";
export { bindingTakesTextKey, fieldOwnsKey, textFieldOf } from "../../apps/system-ui-server/src/client/core/TextFieldKeys.js";
export { path } from "../../apps/system-ui-server/src/client/helpers/path.js";
export { Logger } from "../../apps/system-ui-server/src/client/core/Logger.js";
export { SimpleEventEmitter } from "../../apps/system-ui-server/src/client/core/SimpleEventEmitter.js";
export { TitlebarControls } from "../../apps/system-ui-server/src/client/components/app-shell/TitlebarControls.js";
export { TerminalSessionAccess } from "../../apps/system-ui-server/src/client/components/terminal/TerminalSessionAccess.js";
export { updateTelemetryChart, destroyTelemetryCharts } from "../../apps/system-ui-server/src/client/components/charts/OsTelemetryChart.js";
export * as fileTypes from "../../apps/system-ui-server/src/client/core/FileTypes.js";
export { LiveDocumentWatch, mergeText, textChanges, changedRanges, flashRects, createChangeBar, Debouncer, LIVE_DOCUMENT_STYLES } from "../../apps/system-ui-server/src/client/core/LiveDocument.js";
