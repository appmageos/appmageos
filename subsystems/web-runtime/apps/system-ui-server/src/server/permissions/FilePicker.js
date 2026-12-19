// The system file picker for apps ("Picker + folder grants", 2026-12-06): the
// shell draws the picker on the trusted system overlay, so the person, not the app, chooses. The
// app gets exactly what was picked (PermissionGate.allowPicked), for this session or, when the
// person ticks "Remember for this app", kept with its grants. Same pattern as PermissionPrompt.

import { randomUUID } from "node:crypto";
import { serverText } from "../desktop/serverText.js";

const DEADLINE_MS = 300000; // the longest a transient may stay open

/**
 * @returns {(request: {appId, appName, mode, multiSelect, filters, title, path, writable, offerRemember})
 *   => Promise<{ paths: string[], remember: boolean } | null>}  null = cancelled or closed
 */
export function createFilePicker(appServer) {
  return async ({ appName, mode = "open-file", multiSelect = false, filters = [], title = null, path = "~", writable = false, offerRemember = true }) => {
    const windows = await appServer?.getService?.("DesktopWindowService");
    if (!windows?.openTransientSurface || !windows.awaitTransientResult) {
      throw Object.assign(new Error("The file picker is not available in this session"), { code: "PICKER_UNAVAILABLE" });
    }
    const t = await serverText(appServer);
    const description = mode === "save-file"
      ? t("{app} can save only where you choose.", { app: appName })
      : writable
        ? t("{app} can read and change only what you pick.", { app: appName })
        : t("{app} can read only what you pick.", { app: appName });
    const requestId = randomUUID();
    const result = windows.awaitTransientResult(requestId);
    try {
      await windows.openTransientSurface({
        requestId, component: "resource_picker", lane: "modal", placement: "center",
        source: { coordinateSpace: "screen" }, anchor: {}, deadlineMs: DEADLINE_MS,
        behavior: { keyboard: "exclusive", dismissOnEscape: true, dismissOnOutsideClick: false, dismissOnFocusLoss: false, toggle: false },
        props: {
          kind: "file", mode, filters, allowAllFiles: !filters.length, multiSelect: Boolean(multiSelect), path,
          title: title ? `${appName}: ${title}` : t("{app} asks for a file", { app: appName }),
          description,
          offerRemember: Boolean(offerRemember),
          rememberLabel: t("Remember for {app}", { app: appName }),
        },
      });
    } catch (error) {
      windows.forgetTransientResult?.(requestId);
      throw error;
    }
    let timer;
    const ended = await Promise.race([result, new Promise((resolve) => { timer = setTimeout(() => resolve({ reason: "timeout" }), DEADLINE_MS + 5000); })]);
    clearTimeout(timer);
    windows.forgetTransientResult?.(requestId);
    if (ended?.reason !== "action" || ended.action !== "confirm") return null;
    const payload = ended.payload || {};
    const paths = (Array.isArray(payload.paths) ? payload.paths : payload.path ? [payload.path] : []).filter((p) => typeof p === "string");
    return paths.length ? { paths, remember: payload.remember === true } : null;
  };
}
