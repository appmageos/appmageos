// What a person is told about a recording that went wrong while nobody could see it: the screen was off for a while, or the
// recorder ended by itself. Translated at its source (serverText), like DamagedAppNotice.
import path from "node:path";
import { Logger } from "../../../../user-session-server/src/runtime-kit/index.js";
import { serverText } from "./serverText.js";

const FROM = { appName: "Screenshot", appId: "org.appmage.Screenshot", icon: "exclamation-triangle", category: "system", urgency: "normal" };

/** 75000 is "1:15". */
export function clockTime(ms) {
  const seconds = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

export function screenWasOffNotice({ recordingId, offMs }, t) {
  return { ...FROM, appName: t(FROM.appName), id: `recording-screen-off-${recordingId}`,
    title: t("The screen was off during the recording"),
    text: t("It was off for {time}. The video shows nothing new for that time.", { time: clockTime(offMs) }) };
}

/** SAVED: whether what was recorded until then can be played. */
export function recordingEndedNotice({ recordingId, filepath, saved }, t) {
  return { ...FROM, appName: t(FROM.appName), id: `recording-ended-${recordingId}`,
    title: t("The recording stopped by itself"),
    text: saved ? t("What was recorded until then is in the folder {folder}.", { folder: path.basename(path.dirname(filepath)) }) : t("Nothing of it could be saved.") };
}

export async function notifyRecording({ appServer, notice, details, translate = serverText }) {
  try {
    const notifications = await appServer?.getService?.("OSNotificationService");
    await notifications?.addNotification?.(notice(details, await translate(appServer)));
  } catch (error) {
    Logger.getLogger("os-core", "RecordingNotices").warn("The notice about a recording was not shown", { error: error?.message });
  }
}
