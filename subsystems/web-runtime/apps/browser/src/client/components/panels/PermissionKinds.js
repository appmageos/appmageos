/** Shared across every panel that lists/edits permissions (site-info, site-settings, permission prompt). */
export const PERMISSION_KINDS = ["camera", "microphone", "screen-share", "geolocation", "notifications", "clipboard", "pointer-lock"];

export function permissionLabel(t, kind) {
  return {
    "camera-microphone": t("use your camera and microphone"),
    camera: t("use your camera"),
    microphone: t("use your microphone"),
    "screen-share": t("share your screen"),
    "web-content": t("load content from the web"),
    geolocation: t("know your location"),
    notifications: t("show notifications"),
    clipboard: t("access the clipboard"),
    "pointer-lock": t("hide your mouse pointer")
  }[kind] || t("access a restricted feature");
}
