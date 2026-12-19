// The first-use permission question: one shell-drawn dialog (OsUnifiedDialog on
// the trusted system overlay, origin line "AppMageOS system dialog", which an app cannot draw or
// answer) with Don't allow / Allow once / Always allow. Any other ending (Escape, Enter on the
// default, timeout, the host going away) is "deny".

import { randomUUID } from "node:crypto";
import { serverText } from "../desktop/serverText.js";

const ANSWERS = new Set(["deny", "once", "always"]);
const DEADLINE_MS = 60000;

/** @returns {(request: {appId, appName, permission, label}) => Promise<"deny"|"once"|"always">} */
export function createPermissionPrompter(appServer) {
  return async ({ appId, appName, label }) => {
    const windows = await appServer?.getService?.("DesktopWindowService");
    if (!windows?.openTransientSurface || !windows.awaitTransientResult) return "deny";
    const t = await serverText(appServer);
    const what = t(label);
    const requestId = randomUUID();
    const result = windows.awaitTransientResult(requestId);
    try {
      await windows.openTransientSurface({
        requestId, component: "dialog", lane: "modal", placement: "center",
        source: { coordinateSpace: "screen" }, anchor: {}, deadlineMs: DEADLINE_MS,
        behavior: { keyboard: "exclusive", dismissOnEscape: true, dismissOnOutsideClick: false, dismissOnFocusLoss: false, toggle: false },
        props: {
          type: "choice", icon: "warning", humanOnly: true,
          title: t("Allow {app} to {what}?", { app: appName, what }),
          message: t("{app} ({id}) is an app you installed. You can change this later in Settings, Apps.", { app: appName, id: appId }),
          actions: [
            { id: "deny", label: t("Don't allow") },
            { id: "once", label: t("Allow once") },
            { id: "always", label: t("Always allow"), primary: true },
          ],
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
    return ended?.reason === "action" && ANSWERS.has(ended.action) ? ended.action : "deny";
  };
}
