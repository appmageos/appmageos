const tr = (key, values) => globalThis.translationManager?.t(key, values) ?? key.replace(/\{(\w+)\}/gu, (_, name) => values?.[name] ?? "");

/** docs/usage.md M14: blocks a sender after a question, or lets a blocked one in again. Returns whether something was done. */
export async function changeBlock({ store, address, confirm, log }) {
  const blocked = (store.getState().blockedSenders || []).includes(address.toLowerCase());
  if (!blocked && !(await confirm?.(tr("Block {address}? New mails from this address go to Spam, and so do the ones in your inbox now.", { address }), { title: tr("Block Sender"), confirmLabel: tr("Block") }))) return false;
  try {
    await store.rpc(blocked ? "MailRpc.unblockSender" : "MailRpc.blockSender", blocked ? { address } : { address, alsoHere: true });
    store.notice(tr(blocked ? "{address} is not blocked any more." : "{address} is blocked.", { address }));
    await store.refreshInboxes();
    await store.refreshMessages({ quiet: true });
    return true;
  } catch (error) {
    log?.warn("A sender was not blocked or unblocked", { code: error?.code, error: error?.message });
    store.notice(tr(/^MAIL_/u.test(error?.code || "") ? error.message : "That did not work. Try again."));
    return false;
  }
}
