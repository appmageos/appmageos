// The visible warning when a person's app data could not move into their home at this login
// (since 2026-12-16; appmage_user_dirs.py, user-home-persistence.md section 1b). The
// resolver puts the failure code in APPMAGE_HOME_DATA_WARNING; the apps keep the old location.
import { homeDataWarning } from "../helpers/user-data-paths.js";

const REASONS = {
  "low-space": "Your home folder does not have enough free space.",
  "too-large": "There is too much data to move while you sign in.",
  "interrupted": "An earlier move did not finish.",
  "keyring-not-converted": "Your passwords are being prepared. The move will run at your next sign-in.",
};
const GENERIC = "The move could not finish.";

/** The notification for a warning code, or null when there is nothing to say. */
export function homeDataNotice(code, t) {
  if (!code) return null;
  return {
    id: "home-data-warning",
    title: t("App data is still outside your home folder"),
    text: `${t(REASONS[code] || GENERIC)} ${t("Your apps keep working from the old location, which home encryption does not cover.")}`,
    appName: t("Settings"), icon: "exclamation-triangle", category: "system", urgency: "normal",
  };
}

export async function notifyHomeData({ appServer, notifications, translate, env = process.env, log }) {
  const notice = homeDataNotice(homeDataWarning(env), await translate(appServer));
  if (!notice) return null;
  await notifications.addNotification(notice).catch((error) => log?.warn?.("Home data notice failed", { error: error?.message }));
  return notice;
}
