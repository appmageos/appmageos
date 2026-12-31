/**
 * What the person is asked before contacts are deleted. In an account that takes changes (Google, CardDAV) a contact is deleted too;
 * in the others it stays and is only hidden here (UnifiedContactsService.#deleteContacts). The question names both.
 */
export function deleteQuestion(contacts, t) {
  const sources = contacts.flatMap(contact => (contact?.sources || []).filter(source => source.sourceId !== "source_local" && source.providerType !== "local"));
  const names = takes => [...new Set(sources.filter(source => Boolean(source.takesChanges) === takes).map(source => source.sourceName))].filter(Boolean).join(", ");
  const deleted = names(true), kept = names(false);
  const one = contacts.length === 1;
  const question = one ? t("Delete \"{name}\"?", { name: contacts[0]?.displayName || t("this contact") }) : t("Delete {count} contacts?", { count: contacts.length });
  // Joined by the person from entries with other names: all of them go.
  const called = one ? [...new Set(sources.filter(source => source.takesChanges && source.name).map(source => source.name))] : [];
  const alsoCalled = one ? 0 : contacts.reduce((count, contact) => count + (contact?.sources || []).filter(source => source.takesChanges && source.name && source.name !== contact.displayName).length, 0);
  const where = [
    deleted && t(one ? "It is deleted in {accounts} too." : contacts.length > 10 ? "They are deleted in {accounts} too. If that is a large part of the account, you are asked first." : "They are deleted in {accounts} too.", { accounts: deleted }),
    alsoCalled > 0 && t("Some are joined from entries with other names; {count} of those are deleted there too.", { count: alsoCalled }),
    called.length > 1 && t("These entries are deleted there: {names}.", { names: called.join(", ") }),
    kept && t(one ? "It stays in {accounts} and is only hidden here. Sync does not bring it back here." : "Contacts of {accounts} stay there and are only hidden here. Sync does not bring them back here.", { accounts: kept })
  ].filter(Boolean).join(" ") || t("This can't be undone.");
  return { title: t(one ? "Delete Contact" : "Delete Contacts"), message: `${question} ${where}`, confirmText: t("Delete") };
}

/** Deletes every given contact; the command takes at most 50 at a time. */
export async function deleteContacts(store, contactIds) {
  for (let at = 0; at < contactIds.length; at += 50) await store.execute("contacts.contact.delete", { contactIds: contactIds.slice(at, at + 50) });
}
