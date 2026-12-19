// The data home of each account the gateway serves, from the one resolver
// (/usr/lib/appmage/appmage_user_dirs.py via appmage-user-dirs; user-home-persistence.md section 1b).
// The gateway runs as root and serves several accounts, so it cannot use its own environment.
// A person's data is inside their home since 0.3: while that home is not active, nothing is served
// (and no path under /home/<name> is touched). Answers are cached briefly per uid.
import { resolveUserDirs } from "../../../system-ui-server/src/server/helpers/user-data-paths.js";
import { forbidden } from "./GatewayErrors.js";

export class UserDataHomes {
  constructor({ resolve = resolveUserDirs, ttlMs = 10_000, clock = () => Date.now() } = {}) {
    this.resolve = resolve;
    this.ttlMs = ttlMs;
    this.clock = clock;
    this.cache = new Map();
  }

  async dirs(uid) {
    const key = String(uid);
    if (!/^[1-9][0-9]{0,9}$/.test(key)) throw forbidden("Invalid account");
    const cached = this.cache.get(key);
    if (cached && this.clock() - cached.at < this.ttlMs) return cached.dirs;
    const dirs = await this.resolve(key);
    this.cache.set(key, { at: this.clock(), dirs });
    return dirs;
  }

  /** The account's XDG data home; refuses a person's home that is not active. */
  async dataHome(uid) {
    const dirs = await this.dirs(uid);
    if (dirs.class === "human" && dirs.layout === "home" && !dirs.homeActive) throw forbidden("The account's home is not open");
    return dirs.data;
  }
}
