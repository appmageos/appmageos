/**
 * What is changed in an account while the person removes it (project/docs/architecture/specs/sync-never-deletes-by-mistake.md,
 * "When an account is removed"). From the last count of unsent changes on, a change for that account is refused with this sentence
 * (UserAccountService.refuseWhileRemoving), so none is lost that the question didn't name. An app asks right where the change begins.
 */
export const ACCOUNT_BEING_REMOVED = "This account is being removed.";

export function accountBeingRemovedError(accountId) {
  return Object.assign(new Error(ACCOUNT_BEING_REMOVED), { code: "ACCOUNT_BEING_REMOVED", accountId });
}

/**
 * The changes an app is writing down just now. One that began before the removal was not refused, so the count waits until it is
 * written down. For work on this computer only: what waits for a server is counted instead (MailSync.unsent).
 */
export class ChangesBegun {
  constructor() { this.running = new Set(); }
  async run(work) {
    const run = work();
    this.running.add(run);
    try { return await run; } finally { this.running.delete(run); }
  }
  async written() { await Promise.allSettled([...this.running]); }
}
