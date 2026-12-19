// Installed app files for the gateway: a package install keeps its files inside its
// signed EROFS image, mounted on demand by installedAppRoot (AppPackages, through Root1). The
// gateway serves an app window's files from that mount, so the session holds the mount while the
// app has a window open and releases it once the app's windows are gone.
//
//   acquire(id)        -> { id, root, version, image }  (mounts if needed; throws APP_DISABLED for
//                         an app that is turned off, NOT_FOUND when it isn't installed)
//   reconcile(windows) on every window-list change: an app with no window left (after a short
//                      grace, since the gateway asks before the window shows) is released.
//
// An update or rollback changes the current version: the next acquire holds the new version's
// mount and releases the old one.

import { BaseClass } from "../../../../user-session-server/src/runtime-kit/index.js";

const GRACE_MS = 30_000;

export class AppRootLeases extends BaseClass {
  #leases = new Map();   // id -> { version, root, image, at }
  #pending = new Map();  // id -> in-flight acquire
  #locate;
  #release;
  #graceMs;
  #clock;

  /**
   * @param {{ locate: (id) => Promise<{root, version, image}>, release: ({id, version}) => void,
   *   graceMs?: number, clock?: () => number }} options  locate = installedAppRoot (one mount user
   *   per call), release = releaseAppRoot.
   */
  constructor({ locate, release, graceMs = GRACE_MS, clock = () => Date.now() } = {}) {
    super();
    this.#locate = locate;
    this.#release = release;
    this.#graceMs = graceMs;
    this.#clock = clock;
  }

  async acquire(id) {
    if (this.#pending.has(id)) return this.#pending.get(id);
    const pending = this.#acquire(id).finally(() => this.#pending.delete(id));
    this.#pending.set(id, pending);
    return pending;
  }

  async #acquire(id) {
    // Every acquire asks installedAppRoot again: a turned-off app fails here at once.
    const located = await this.#locate(id);
    const held = this.#leases.get(id);
    if (held && held.version === located.version) {
      if (located.image) this.#drop({ id, version: located.version }); // one user per lease
      held.at = this.#clock();
      return { id, root: held.root, version: held.version, image: held.image };
    }
    if (held?.image) this.#drop({ id, version: held.version }); // updated or rolled back
    const lease = { version: located.version, root: located.root, image: Boolean(located.image), at: this.#clock() };
    this.#leases.set(id, lease);
    return { id, root: lease.root, version: lease.version, image: lease.image };
  }

  /** Release the apps that have no window left. `windows`: the compositor list ({ appId }). */
  reconcile(windows = []) {
    if (!this.#leases.size) return [];
    const open = new Set(windows.map((w) => w?.appId).filter(Boolean));
    const released = [];
    for (const [id, lease] of this.#leases) {
      if (open.has(id) || this.#clock() - lease.at < this.#graceMs) continue;
      this.#leases.delete(id);
      if (lease.image) this.#drop({ id, version: lease.version });
      released.push(id);
    }
    return released;
  }

  held() {
    return [...this.#leases].map(([id, lease]) => ({ id, version: lease.version, image: lease.image }));
  }

  #drop({ id, version }) {
    try { this.#release({ id, version }); } catch (error) { this.log.warn("Releasing an app image failed", { id, version, error: error?.message }); }
  }
}
