// Where a new contact is saved, said before the person saves it: the same in Contacts, Phone and Mail.
// `sources` is the answer of ContactsRpc.listSources; `t` translates.

export const THIS_COMPUTER = "source_local";

const nameOf = (source) => source.displayName || source.name || source.id;

/** The places that take a new contact, accounts first: [{ id, name, isDefault }]. */
export function contactPlaces(sources, t) {
  const accounts = (Array.isArray(sources) ? sources : []).filter((source) => source.writable && source.id !== THIS_COMPUTER)
    .map((source) => ({ id: source.id, name: nameOf(source), isDefault: source.isDefault === true }));
  return [...accounts, { id: THIS_COMPUTER, name: t("Only on this computer"), own: true, isDefault: !accounts.some((place) => place.isDefault) }];
}

/** The sentence for a place. */
export function whereSaved(place, t) {
  return place.id === THIS_COMPUTER ? t("This contact is saved only on this computer.") : t("This contact is saved in {account} and on this computer.", { account: place.name });
}

/** Asks in a dialog; the id of the place, or null when the person doesn't want to save. */
export async function askWhere({ showDialog, name, sources, t }) {
  const places = contactPlaces(sources, t), first = places.find((place) => place.isDefault);
  const answer = await showDialog("choice", `${t("Save {name} in Contacts?", { name })}\n${whereSaved(first, t)}`, {
    title: t("Add to Contacts"),
    actions: [
      { id: "cancel", value: "cancel", label: t("Cancel") },
      ...places.filter((place) => place !== first).map((place) => ({ id: place.id, value: place.id, label: place.id === THIS_COMPUTER ? place.name : t("Save in {account}", { account: place.name }) })),
      { id: first.id, value: first.id, label: first.id === THIS_COMPUTER ? t("Save Contact") : t("Save in {account}", { account: first.name }), primary: true }
    ]
  });
  return places.some((place) => place.id === answer) ? answer : null;
}
