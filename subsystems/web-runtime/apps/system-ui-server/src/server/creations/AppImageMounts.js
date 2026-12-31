// Mounting installed app images through Root1 (never sudo).
//
// org.appmage.Root1 MountAppImage / UnmountAppImage (appmage_dbus_server/app_images.py), reached
// through the session agent, check polkit org.appmage.apps.mount, take only { id, slot,
// verityDigest }, open the image in the caller's own store, measure its fs-verity digest on that
// descriptor and mount that same inode read-only, nodev, nosuid at /run/appmage/apps/<uid>/<id>@<slot>.
//
// Mounted on first use (installedAppRoot), unmounted after it has been idle, mounted again on
// demand after a reboot (/run is empty then).
import { rootReason } from "../helpers/root-refusal.js";
import { BaseClass } from "../../../../user-session-server/src/runtime-kit/index.js";

const IDLE_MS = 10 * 60 * 1000;
const problem = (code, error) => Object.assign(new Error(error), { code });

/**
 * The real client: changes go through the session agent (Root1ClientService, the one user-session
 * transport for Root1 mutations; it forwards the typed app-image-mount/-unmount verbs), reading
 * the person's own mounts is a direct D-Bus call.
 */
export function root1AppImages(appServer) {
  const agent = async (verb, payload) => {
    const root1 = await appServer.getService("Root1ClientService");
    let result;
    try {
      result = await root1.run([verb, JSON.stringify(payload)], { timeout: 120_000, domain: "App image" });
    } catch (error) {
      throw problem(rootReason(error) === "NotAuthorized" ? "NOT_AUTHORIZED" : "MOUNT_FAILED", error.message);
    }
    if (!result?.ok) throw problem(result?.code || "MOUNT_FAILED", result?.error || "Root1 refused the request.");
    return result;
  };
  return {
    async *readImage(payload) {
      const root1 = await appServer.getService("Root1ClientService");
      yield* root1.readAppImage(payload);
    },
    content: (payload) => agent("app-image-content", payload),
    mount: (payload) => agent("app-image-mount", payload),
    unmount: (payload) => agent("app-image-unmount", payload),
    async list() {
      const { root1Interface } = await import("../helpers/system-bus.js");
      return JSON.parse(await (await root1Interface()).AppImageList());
    },
  };
}

/** Keeps track of who uses which mount and unmounts idle ones. */
export class AppImageMounts extends BaseClass {
  constructor(appServer, { client = null, idleMs = IDLE_MS } = {}) {
    super(appServer);
    this._client = client;
    this.idleMs = idleMs;
    this.mounted = new Map();
    this.unmounting = new Map();
  }

  async client() {
    if (!this._client) this._client = root1AppImages(this.appServer);
    return this._client;
  }

  async *readImage(payload) {
    yield* (await this.client()).readImage(payload);
  }

  async content(payload) {
    return (await this.client()).content(payload);
  }

  /** Mount (or reuse) and return { path }. Each mount() is one user until release(). */
  async mount({ id, slot, verityDigest }) {
    const key = `${id}@${slot}`;
    const closing = this.unmounting.get(key);
    if (closing) await closing;
    const known = this.mounted.get(key);
    if (known) {
      if (known.verityDigest !== verityDigest) throw problem("DIGEST_MISMATCH", "A different image is using this slot.");
      clearTimeout(known.timer);
      known.users += 1;
      return known.ready;
    }
    const ready = this.client().then(client => client.mount({ id, slot, verityDigest })).then(result => {
      this.log.info("App image mounted", { id, slot, path: result.path, reused: Boolean(result.alreadyMounted) });
      return { path: result.path };
    });
    const entry = { ready, verityDigest, users: 1, timer: null };
    this.mounted.set(key, entry);
    try {
      return await ready;
    } catch (error) {
      if (this.mounted.get(key) === entry) this.mounted.delete(key);
      throw error;
    }
  }

  /** The caller is done with it: unmount once nobody has used it for the idle time. */
  release({ id, slot }) {
    const key = `${id}@${slot}`;
    const known = this.mounted.get(key);
    if (!known) return;
    known.users = Math.max(0, known.users - 1);
    if (known.users > 0) return;
    clearTimeout(known.timer);
    known.timer = setTimeout(() => this.unmount({ id, slot }).catch((error) => this.log.warn("Idle unmount failed", { id, slot, error: error.message })), this.idleMs);
    known.timer.unref?.();
  }

  /** Unmount now. */
  async unmount({ id, slot }) {
    const key = `${id}@${slot}`;
    const known = this.mounted.get(key);
    if (this.unmounting.has(key)) return this.unmounting.get(key);
    if (known) clearTimeout(known.timer);
    this.mounted.delete(key);
    const closing = (async () => {
      await known?.ready.catch(() => {});
      return (await this.client()).unmount({ id, slot });
    })();
    this.unmounting.set(key, closing);
    try {
      return await closing;
    } catch (error) {
      this.log.warn("App image unmount failed", { id, slot, code: error.code, error: error.message });
      throw error;
    } finally {
      this.unmounting.delete(key);
    }
  }
}
