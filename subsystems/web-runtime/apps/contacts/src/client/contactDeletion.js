/**
 * What the person is asked before contacts are deleted. Synced contacts are deleted on this computer only
 * (UnifiedContactsService.#deleteContacts): the question says so and names the accounts that keep them.
 */
export function deleteQuestion(contacts, t) {
  const accounts = [...new Set(contacts.flatMap(contact => (contact?.sources || [])
    .filter(source => source.sourceId !== "source_local" && source.providerType !== "local").map(source => source.sourceName)))].filter(Boolean);
  const one = contacts.length === 1;
  const question = one ? t("Delete \"{name}\"?", { name: contacts[0]?.displayName || t("this contact") }) : t("Delete {count} contacts?", { count: contacts.length });
  const where = accounts.length
    ? t(one ? "It is deleted on this computer only and stays in {accounts}. Sync does not bring it back here." : "Synced contacts are deleted on this computer only and stay in {accounts}. Sync does not bring them back here.", { accounts: accounts.join(", ") })
    : t("This can't be undone.");
  return { title: t(one ? "Delete Contact" : "Delete Contacts"), message: `${question} ${where}`, confirmText: t("Delete") };
}

/** Deletes every given contact; the command takes at most 50 at a time. */
export async function deleteContacts(store, contactIds) {
  for (let at = 0; at < contactIds.length; at += 50) await store.execute("contacts.contact.delete", { contactIds: contactIds.slice(at, at + 50) });
}
