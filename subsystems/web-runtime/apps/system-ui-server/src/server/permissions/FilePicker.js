// The system file picker for apps ("Picker + folder grants", 2026-12-06): the
// shell draws the picker on the trusted system overlay, so the person, not the app, chooses. The
// app gets exactly what was picked (PermissionGate.allowPicked), for this session or, when the
// person ticks "Remember for this app", kept with its grants. Same pattern as PermissionPrompt.

import { showQuestion } from "../desktop/PersonQuestion.js";
import { serverText } from "../desktop/serverText.js";

const DEADLINE_MS = 300000; // the longest a transient may stay open

/**
 * @returns {(request: {appId, appName, mode, multiSelect, filters, title, path, writable, offerRemember})
 *   => Promise<{ paths: string[], remember: boolean } | null>}  null = cancelled or closed
 */
export function createFilePicker(appServer) {
  return async ({ appName, mode = "open-file", multiSelect = false, filters = [], title = null, path = "~", writable = false, offerRemember = true }) => {
    const t = await serverText(appServer);
    const description = mode === "save-file"
      ? t("{app} can save only where you choose.", { app: appName })
      : writable
        ? t("{app} can read and change only what you pick.", { app: appName })
        : t("{app} can read only what you pick.", { app: appName });
    const ended = await showQuestion(appServer, {
      component: "resource_picker", deadlineMs: DEADLINE_MS,
      props: {
        kind: "file", mode, filters, allowAllFiles: !filters.length, multiSelect: Boolean(multiSelect), path,
        // The app's own words go under the title, never in it.
        title: t("{app} asks for a file", { app: appName }),
        description: title ? `${title}\n${description}` : description,
        offerRemember: Boolean(offerRemember),
        rememberLabel: t("Remember for {app}", { app: appName }),
      },
    }).catch(() => { throw Object.assign(new Error("The file picker is not available in this session"), { code: "PICKER_UNAVAILABLE" }); });
    if (ended?.reason !== "action" || ended.action !== "confirm") return null;
    const payload = ended.payload || {};
    const paths = (Array.isArray(payload.paths) ? payload.paths : payload.path ? [payload.path] : []).filter((p) => typeof p === "string");
    return paths.length ? { paths, remember: payload.remember === true } : null;
  };
}
