import { readJsonSafe } from "../../../../../user-session-server/src/runtime-kit/index.js";

/** Root's file: what an administrator sets for a computer nobody sits at. The person's choice in Settings comes first. */
export const ADMIN_FILE = "/etc/appmage/paired-devices.json";

/** The administrator's setting for devices this computer can't recognise, or null. */
export async function unrecognisedDefault(file = ADMIN_FILE) {
  return (await readJsonSafe(file, null))?.unrecognisedRemoteDesktops || null;
}
