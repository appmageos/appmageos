// One notice for every save that is in place while the disk did not confirm it (AtomicPersistence, error.published):
// settings, Office, the keyring and app installation finish their work, and the person hears here that the change may not
// survive a power cut. A failing disk refuses many saves in a row, so it is said at most once in ten minutes.
import { onUnconfirmedSave } from "../../../../user-session-server/src/runtime-kit/index.js";

const AGAIN_AFTER_MS = 10 * 60_000;

export class DiskNotConfirmedNotice {
  constructor({ notifications, translate, log, now = Date.now, watch = onUnconfirmedSave }) {
    Object.assign(this, { notifications, translate, log, now, watch });
    this.last = -Infinity;
  }

  start() {
    this.end = this.watch(() => { this.tell().catch((error) => this.log?.warn?.("Notice of an unconfirmed save failed", { error: error?.message })); });
    return this;
  }

  stop() { this.end?.(); this.end = null; }

  async tell() {
    if (this.now() - this.last < AGAIN_AFTER_MS) return;
    this.last = this.now();
    const t = await this.translate();
    await this.notifications.addNotification({
      id: "disk-not-confirmed",
      title: t("Saved, but the disk did not confirm it"),
      text: t("Your last change is in place, but it can be lost if the computer loses power or the disk is removed. The disk may be failing: copy your important files to another disk."),
      appName: t("Settings"), appId: "org.appmage.Settings", icon: "exclamation-triangle", category: "system", urgency: "normal",
      target: { tab: "storage-analyzer" },
    });
  }
}
