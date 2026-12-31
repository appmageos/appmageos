// What the person is asked about the guests of an event: whether the account mails them. A calendar kept on this
// computer mails nobody, so it asks nothing.
const LABELS = { all: "Email all guests", external_only: "Email only guests without Google Calendar", none: "Don't email guests" };

const guestsOf = (event) => (event?.attendees || []).filter((guest) => guest?.isSelf !== true);

/** The account's choices for an event with guests, or null when there is nobody to mail or no account that mails. */
export function guestMailOf(calendars, event) {
  const notices = (calendars || []).find((calendar) => calendar.id === event?.calendarId)?.guestNotices;
  return notices?.choices?.length && guestsOf(event).length ? notices : null;
}

/** The menu's entries: value and translation key. */
export const guestMailOptions = (notices) => ["all", "external_only", "none"].filter((value) => notices.choices.includes(value)).map((value) => ({ value, label: LABELS[value] }));

/** The line below the menu, as a translation key; empty when there is nothing to add. */
export function guestMailNote({ notices, choice, guests }) {
  if (!guests) return "";
  if (!notices) return "This calendar doesn't email guests.";
  return choice === "none" && notices.quietReachesGuests ? "Guests get no email, but the event can still appear in their calendar." : "";
}

/** Whether an event asks this person "Going?": an invitation with guests, not an event they made themselves. */
export function asksForAnswer(event) {
  const guests = event.attendees || [];
  return guests.length > 0 && !guests.some((guest) => guest.isSelf && guest.isOrganizer);
}
