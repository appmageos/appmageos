const tr = (key, values) => globalThis.translationManager?.t(key, values) ?? key.replace(/\{(\w+)\}/gu, (_, name) => values?.[name] ?? "");
const QUESTIONS = {
  web: "Leave the mailing list of {sender}? Mail asks the list at this address:\n\n{address}\n\nThe list learns by it that somebody reads your mail address.",
  mail: "Leave the mailing list of {sender}? A mail is sent from your account to:\n\n{address}\n\nThe list learns by it that somebody reads your mail address.",
  page: "The list of {sender} has a page for leaving it. It opens in the browser, and you finish it there:\n\n{address}"
};

/** docs/usage.md M13: shows where the request goes, and asks. Returns whether something was done. */
export async function askToUnsubscribe({ store, message, confirm, log }) {
  const { way, address } = message.unsubscribe || {};
  if (!QUESTIONS[way]) return false;
  const sender = message.from?.name || message.from?.address || "";
  if (!(await confirm?.(tr(QUESTIONS[way], { sender, address }), { title: tr("Unsubscribe"), confirmLabel: tr(way === "page" ? "Open Page" : "Unsubscribe") }))) return false;
  try {
    const result = await store.rpc("MailRpc.unsubscribe", { messageId: message.id, address });
    if (result.open) await store.rpc("DesktopAppRegistryRpc.openUrl", { url: result.open });
    else store.notice(tr(way === "mail" ? "The mail to the list is on its way." : "The list has taken your request."));
    if (!result.open) await store.loadThread(message);
    return true;
  } catch (error) {
    log?.warn("A mailing list was not left", { code: error?.code, error: error?.message });
    store.notice(tr(/^MAIL_/u.test(error?.code || "") ? error.message : "That did not work. Try again."));
    return false;
  }
}
