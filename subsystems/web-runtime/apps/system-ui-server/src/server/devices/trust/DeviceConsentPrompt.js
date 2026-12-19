// The first-connection question for a MageLink device: one shell-drawn dialog on the
// trusted system overlay ("AppMageOS system dialog", which no app can draw or answer; humanOnly, so
// the Assistant and automation can't answer it either), same mechanism as the app permission
// question (permissions/PermissionPrompt.js). Don't allow is the default; any other ending (Escape,
// timeout, the host going away) is "deny".
import { randomUUID } from "node:crypto";
import { serverText } from "../../desktop/serverText.js";

const DEADLINE_MS = 60_000;
const PLATFORM_NAMES = { android: "Android", ios: "iPhone or iPad", windows: "Windows", macos: "Mac", linux: "Linux", web: "web browser", appmageos: "AppMageOS" };

/** @returns {(req: {deviceName, ownerEmail, platform, keyStrength, capability}) => Promise<"allow"|"deny">} */
export function createDeviceConsentPrompter(appServer) {
  return async ({ deviceName, ownerEmail, platform, keyStrength }) => {
    const windows = await appServer?.getService?.("DesktopWindowService");
    if (!windows?.openTransientSurface || !windows.awaitTransientResult) return "deny";
    const t = await serverText(appServer);
    const requestId = randomUUID();
    const result = windows.awaitTransientResult(requestId);
    const weak = ["software", "web"].includes(String(keyStrength));
    try {
      await windows.openTransientSurface({
        requestId, component: "dialog", lane: "modal", placement: "center",
        source: { coordinateSpace: "screen" }, anchor: {}, deadlineMs: DEADLINE_MS,
        behavior: { keyboard: "exclusive", dismissOnEscape: true, dismissOnOutsideClick: false, dismissOnFocusLoss: false, toggle: false },
        props: {
          type: "choice", icon: "warning", humanOnly: true,
          title: t("Allow {device} of {person} to connect?", { device: deviceName, person: ownerEmail || t("someone in your account") }),
          message: [
            t("This {platform} device signed in to MageLink with that AppMage Account. If you allow it, it can open the sessions your account lets that person open on this computer, without asking here again.", { platform: t(PLATFORM_NAMES[platform] || "MageLink") }),
            weak ? t("Its key is kept in software, not in secure hardware.") : "",
            t("You can remove it any time in Settings, Connected devices."),
          ].filter(Boolean).join(" "),
          actions: [
            { id: "deny", label: t("Don't allow"), primary: true },
            { id: "allow", label: t("Allow") },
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
    return ended?.reason === "action" && ended.action === "allow" ? "allow" : "deny";
  };
}
