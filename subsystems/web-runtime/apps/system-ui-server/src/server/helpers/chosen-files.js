// The files that a person chose in the save window, for uploads in pieces outside the home folder (upload-sessions.js).
//
// The desktop service notes one when the save window itself ends with a choice (DesktopWindowService.triggerTransientAction),
// after "Replace it?" was answered: no app and no RPC can add one. It holds for that exact file, not its folder, and for
// the app that opened the window. Like the files that an installed app was given, it lasts for the session: saving the
// same file again asks nothing. It ends 12 hours after its last use, and only the newest 64 are kept.
import { realPlace } from "../permissions/ApprovedPlaces.js";

const LASTS_MS = 12 * 3_600_000;
const MOST = 64;
/** Never written to in pieces, whoever chose it: the system's own state, devices and other programs' sockets. */
const SYSTEM_PLACES = ["/proc", "/sys", "/dev", "/run", "/var/lib/appmage", "/usr", "/etc", "/boot", "/efi"];

export class ChosenFiles {
  constructor({ now = () => Date.now() } = {}) { this.now = now; this.files = new Map(); }

  async note(appId, file) {
    const app = String(appId || "");
    if (!app || typeof file !== "string" || !file.startsWith("/")) return;
    this.#keep(`${app}\0${await realPlace(file)}`);
  }

  /** `real`: the real place that is about to be written. */
  has(appId, real) {
    const key = `${appId}\0${real}`, until = this.files.get(key);
    if (!appId || until === undefined) return false;
    if (until < this.now()) { this.files.delete(key); return false; }
    // A disk under /run/media is one that is mounted for a person; the rest of /run is the system's.
    if (!real.startsWith("/run/media/") && SYSTEM_PLACES.some((place) => real === place || real.startsWith(`${place}/`))) return false;
    this.#keep(key);
    return true;
  }

  #keep(key) {
    this.files.delete(key);
    this.files.set(key, this.now() + LASTS_MS);
    if (this.files.size > MOST) this.files.delete(this.files.keys().next().value);
  }
}

export const chosenFiles = new ChosenFiles();
