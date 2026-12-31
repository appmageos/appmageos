/**
 * A presenter view: opens a second window of an app on another monitor, full screen, and leaves the keyboard in the
 * window that asked. `request`: { appId, filePath?, tab?, fullscreen? }. Resolves with { ok, monitor, windowInstanceId }, or
 * { ok: false, code: "NO_MONITOR_THERE" } with one monitor or a mirrored picture; the app then shows it in its own window.
 */
export const openOnOtherMonitor = (component, request) => component.rpc("DesktopWindowRpc.openOnOtherMonitor", request);
