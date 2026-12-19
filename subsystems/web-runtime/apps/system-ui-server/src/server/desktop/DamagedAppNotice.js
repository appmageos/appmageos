// The notification when an installed app can't start because its files are damaged: a power cut or a
// failing drive lost their fs-verity data, so the kernel refuses to open them (APP_DAMAGED).
// Installing the app again repairs it; the person's data is never in those files. Translated at
// its source (serverText), like CacheClearedNotice.
import path from "node:path";
import { readFile } from "node:fs/promises";
import { Logger } from "../../../../user-session-server/src/runtime-kit/index.js";
import { serverText } from "./serverText.js";

export function damagedAppNotice({ id, name }, t) {
  return {
    id: `app-damaged-${id}`, // one per app, however often it is opened
    title: t("{app} needs to be installed again", { app: name || id }),
    text: t("Its program files were damaged, for example by a sudden loss of power. Install it again from App Center. Its data is kept."),
    appName: t("App Center"), appId: "org.appmage.AppCenter", icon: "exclamation-triangle", category: "system", urgency: "normal",
  };
}

export async function notifyDamagedApp({ appServer, home, id, translate = serverText }) {
  try {
    const state = await readFile(path.join(home, "appmage", "apps", id, "state.json"), "utf8").then(JSON.parse).catch(() => null);
    const notifications = await appServer?.getService?.("OSNotificationService");
    if (typeof notifications?.addNotification !== "function") return null;
    const notice = damagedAppNotice({ id, name: state?.name }, await translate(appServer));
    await notifications.addNotification(notice);
    return notice;
  } catch (error) {
    Logger.getLogger("os-core", "DamagedAppNotice").warn("Damaged app notice failed", { id, error: error?.message });
    return null;
  }
}
