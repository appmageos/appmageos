// Why an app can't open its data yet, in words: the same for Mail, Calendar and Chat, on the screen and in the
// answer the Assistant gets. The server's side is server/database/opensByItself.js.
import { formatBytes } from "./OsDownloadStatus.js";

/** The code of the error every use of such an app's data gets; its `details` say why. */
export const WAITS_TO_OPEN = "WAITS_TO_OPEN";
/** How often an app that shows this asks again. The server tries by itself; asking keeps the numbers right. */
export const ASK_AGAIN_MS = 10_000;

/** The details of an error that says the data can't be opened yet, or null for every other error. */
export const waitsToOpen = (error) => error?.code === WAITS_TO_OPEN ? error.details || {} : null;

// What is needed is rounded up and what is free is rounded down, so the two never read as if it already fitted.
const step = (bytes) => bytes >= 1e9 ? 1e7 : 1e6;
const atLeast = (bytes) => formatBytes(Math.ceil(bytes / step(bytes)) * step(bytes));
const atMost = (bytes) => formatBytes(Math.floor(bytes / step(bytes)) * step(bytes));

function nothingLost(app, t) {
  switch (app) {
    case "mail": return t("No mail is lost.");
    case "calendar": return t("No event is lost.");
    case "chat": return t("No message is lost.");
    default: return t("Nothing is lost.");
  }
}

/**
 * @param {{ app: "mail"|"calendar"|"chat", reason?: string, neededBytes?: number, freeBytes?: number }} details
 * @param {(key: string, values?: object) => string} t
 * @returns {{ title: string, lines: string[] }} a title and the sentences below it
 */
export function waitingToOpenText({ app: id, reason, neededBytes, freeBytes } = {}, t) {
  const app = { mail: () => t("Mail"), calendar: () => t("Calendar"), chat: () => t("Chat") }[id]?.() ?? String(id || "");
  if (reason === "NO_SPACE") {
    const sizes = neededBytes > 0 && Number.isFinite(freeBytes);
    return { title: t("{app} is waiting for free space", { app }), lines: [
      ...(sizes ? [t("It needs {need} of free space and {free} is free.", { need: atLeast(neededBytes), free: atMost(freeBytes) })] : []),
      t("Free some space on this computer, and {app} opens by itself.", { app }), nothingLost(id, t)] };
  }
  const why = reason === "NOT_WRITABLE" ? t("{app} can't write to its folder. It tries again by itself.", { app })
    : t("A safe copy of your data could not be made, so nothing was changed. {app} tries again by itself.", { app });
  return { title: t("{app} can't open yet", { app }), lines: [why, nothingLost(id, t)] };
}
