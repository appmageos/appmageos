import { appDialogs } from "@appmage/app-sdk/component";
import { inSeries } from "./dates.js";
import { guestMailOf } from "./guest-mail.js";
import { RecurringEditScopeDialog } from "./components/RecurringEditScopeDialog.js";

/**
 * Give a dragged or resized occurrence its new time: which events of a series is asked first, then whether an online calendar may be
 * changed. Nobody is mailed, or it is asked: some accounts
 * tell the guests of every change. `timing` is { eventId, allDay, start, end }.
 */
export function moveOccurrence(store, occ, timing, { resize = false } = {}) {
  const calendar = store.state.calendars.find((item) => item.id === occ.calendarId), remote = calendar?.providerType !== "local";
  const notices = guestMailOf(store.state.calendars, occ), mails = Boolean(notices) && !notices.choices.includes("none");
  const save = async (scope) => {
    if (remote) {
      // The OS dialog, awaited (never WebKit's stock confirm). Plain text: the dialog escapes it.
      const ok = await appDialogs.confirm(mails ? "Change the time of \"{title}\" in {calendar}? All its guests are emailed about it." : resize ? "Change the end of \"{title}\" and sync it to {calendar}?" : "Move \"{title}\" and sync changes to {calendar}?", {
        title: resize ? "Change event" : "Move event",
        vars: { title: occ.title || appDialogs.t("event"), calendar: calendar?.name || appDialogs.t("remote calendar") },
        labels: { primary: resize ? "Change" : "Move", secondary: "Cancel" },
      });
      if (!ok) return null;
    }
    return store.run("calendar.event.update", { ...timing, scope, acknowledgeRemoteWrite: remote, notifyAttendees: mails ? "all" : "none" });
  };
  if (inSeries(occ)) return RecurringEditScopeDialog.show(resize ? "Edit" : "Move", save);
  return save("event");
}

/** Answer an invitation. Of a repeating one, for this day or for all of its days is asked first. */
export function answerInvitation(store, occ, response) {
  const answer = (scope) => store.respondToEvent(occ.id, response, scope).catch(() => {}); // the store shows why it failed
  if (!inSeries(occ)) return answer();
  return RecurringEditScopeDialog.show("Answer", answer, { scopes: ["event", "series"] });
}
