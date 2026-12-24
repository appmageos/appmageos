const same = (guest) => String(guest?.email ?? "").trim().toLowerCase();

/**
 * The guests of an event after a change of the list made here. The account takes the list as a whole, and somebody else may have
 * changed it meanwhile, so only what was changed here is done to the list the account has now: who was added comes on it, who was taken
 * off goes; everybody else stays as they are there, with their answers.
 * @template T
 * @param {T[]} there the account's list now
 * @param {{email: string}[]} wanted the list as it was saved here
 * @param {{email: string}[] | null} before the list the change was made on; without it `wanted` is the whole list
 * @param {(guest: T) => string} [emailOf]
 * @returns {(T | {email: string})[]} the account's own entries, and those of `wanted` for the added
 */
export function guestsAfter(there, wanted, before, emailOf = (guest) => guest.email) {
  const key = (guest) => same({ email: emailOf(guest) });
  const now = new Map(there.map((guest) => [key(guest), guest]));
  if (!before) return wanted.map((guest) => now.get(same(guest)) || guest);
  const known = new Set(before.map(same)), kept = new Set(wanted.map(same));
  return [...there.filter((guest) => kept.has(key(guest)) || !known.has(key(guest))), ...wanted.filter((guest) => !known.has(same(guest)) && !now.has(same(guest)))];
}
