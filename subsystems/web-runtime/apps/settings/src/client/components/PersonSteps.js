// What only the person can finish on a page: typing a password or reading a key. The Assistant opens the page and points at
// the control; the person presses it and goes on in the system's own window. The Assistant hears whether it was done, never
// what was typed or shown.
import { ROW_FLASH_CLASS, flashStyles } from "./panels/helpers/settingRowHighlight.js";

/** One step: its page, the control on it, and the call whose answer says that it was done. */
export const PERSON_STEPS = Object.freeze({
  "show-recovery-key": { panel: "security", control: "#btn-disk-show-key", call: "DiskProtectionRpc.showRecoveryKey" },
  "new-recovery-key": { panel: "security", control: "#btn-disk-new-key", call: "DiskProtectionRpc.makeNewRecoveryKey" },
  "backup-recovery-key": { panel: "backup", control: '[data-action="recovery-key"]', within: "id", call: "StorageRpc.addBackupRecoveryKey" },
  "attach-backup": { panel: "backup", control: '[data-action="attach"]', call: "StorageRpc.attachBackup" },
  "show-sync-code": { panel: "appmage-account", control: '[data-act="show-code"], [data-testid="recovery-code"]', call: "AccountSyncRpc.syncCode" },
  "enter-sync-code": { panel: "appmage-account", control: '[data-act="enter-code"]', call: "AccountSyncRpc.useSyncCode" },
  "my-password": { panel: "my-account", control: "#input-current-password", call: "SystemRpc.changeMyPassword" },
  "user-password": { panel: "users", control: ".btn-change-password", within: "user", call: "SystemRpc.setUserPassword" },
});
const WAIT_MS = 5000;

export class PersonSteps {
  constructor(shell) { this.shell = shell; this.current = null; }

  /** Points at the control of `step` on its open page. `which`: which backup (its id) or which account (its name). */
  async point(step, which) {
    const { control, within, panel } = PERSON_STEPS[step];
    if (within && !which) throw Object.assign(new Error(`Say which one in which: ${within === "id" ? "the backup's id" : "the account's name"}.`), { code: "INVALID_COMMAND_INPUT" });
    const root = () => this.shell.element?.querySelector(".settings-content");
    const find = () => [...(root()?.querySelectorAll(control) || [])].find((one) => !within || one.dataset[within] === which || one.closest(`[data-${within}]`)?.dataset[within] === which);
    const deadline = Date.now() + WAIT_MS; // a card of the page may still be reading
    let found = find();
    while (!found && Date.now() < deadline) { await new Promise((resolve) => setTimeout(resolve, 50)); found = find(); }
    if (!found) throw Object.assign(new Error("This isn't offered on the page now. The page says why, or it was done already."), { code: "TARGET_NOT_FOUND" });
    const card = found.closest(".user-account-card");
    if (card && !card.classList.contains("is-expanded")) card.querySelector(".user-row-header")?.click();
    flashStyles();
    found.scrollIntoView?.({ block: "center", behavior: "auto" });
    found.classList.add(ROW_FLASH_CLASS);
    setTimeout(() => found.classList.remove(ROW_FLASH_CLASS), 6000);
    this.current = { step, panel, ...(which ? { which } : {}), state: "waiting" };
    this.shell.notifyStateChange?.();
    return { ...this.current };
  }

  /** The page called `method`: the step it belongs to is done, or didn't work and still waits. */
  called(method, ok) {
    if (this.current?.state !== "waiting" && this.current?.state !== "failed") return;
    if (PERSON_STEPS[this.current.step].call !== method) return;
    this.current = { ...this.current, state: ok ? "done" : "failed" };
    this.shell.notifyStateChange?.();
  }
}
