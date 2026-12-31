// A setting that turned out not to be in force after its save had answered: told once, in the person's language, with the
// page it is on. Settings, when open, shows the same words from the event "settings-not-applied".
import { notAppliedText } from "../../client/core/SettingsApplyText.js";

/** The Settings page a group is on, where it has another name. */
const PAGES = { animations: "appearance", "input-devices": "mouse-touchpad", "keyboard-layout": "language", locale: "language", "night-light": "display", panel: "dock", regional: "locale" };

export async function notifySettingsNotApplied({ appServer, details, translate }) {
  const [notifications, t] = await Promise.all([appServer.getService("OSNotificationService"), translate(appServer)]);
  await notifications.addNotification({
    id: `settings-not-applied-${details.group}`, title: t("A setting did not take effect"), text: notAppliedText(details, t),
    appName: t("Settings"), appId: "org.appmage.Settings", icon: "exclamation-triangle", category: "system", urgency: "normal",
    target: { tab: PAGES[details.group] || details.group },
  });
}
