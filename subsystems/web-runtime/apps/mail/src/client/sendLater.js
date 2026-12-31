import { timeField } from "@appmage/app-sdk/time-field";
import { bindComposerMenu } from "./composerMenu.js";

const tr = (key, values) => globalThis.translationManager?.t(key, values) ?? key;
const TOO_SOON_MS = 60_000, YEAR_MS = 365 * 86_400_000;

/** A day and time in the person's own way of writing, with the day of the week. */
export function longTime(iso) {
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? "" : at.toLocaleString(globalThis.document?.documentElement?.lang || [], { weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", ...(at.getFullYear() === new Date().getFullYear() ? {} : { year: "numeric" }) });
}

/** The times offered right now: [{ label, at }]. Only ones that are still well ahead. */
export function suggestedTimes(now = new Date()) {
  const day = (days, hour) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, hour);
  const untilMonday = ((8 - now.getDay()) % 7) || 7;
  return [{ label: "Later today", at: day(0, 18) }, { label: "Tomorrow morning", at: day(1, 8) }, { label: "Tomorrow afternoon", at: day(1, 13) },
    ...(untilMonday > 1 ? [{ label: "Monday morning", at: day(untilMonday, 8) }] : [])].filter(({ at }) => at - now > 30 * 60_000);
}

const two = (n) => String(n).padStart(2, "0");
const dayText = (d) => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;

/** The words of the menu beside Send (docs/usage.md W17), and of Snooze (M16). */
const SEND = { title: "Send Later", own: "Send at this time", note: "This computer has to be on then, with you signed in. If it is off, the mail goes when it is on again; after more than 12 hours Mail asks you first." };
export const SNOOZE = { title: "Snooze Until", own: "Snooze until this time", note: "It is out of the inbox only on this computer. Your phone still shows it there." };

/** A menu of times: suggested ones, or one of the person's own. */
export function bindSendLater(button, menu, { send, esc, rpc = null, now = () => new Date(), words = SEND }) {
  let times = [], time = null;
  const bound = bindComposerMenu(button, menu, {
    html: () => {
      const today = now();
      times = suggestedTimes(today);
      return `<div class="menu-header">${esc(tr(words.title))}</div>
        ${times.map((t, i) => `<button class="menu-item" role="menuitem" data-choose="${i}"><span>${esc(tr(t.label))}</span><span>${esc(longTime(t.at.toISOString()))}</span></button>`).join("")}
        <div class="menu-divider"></div>
        <div class="send-later-own">
          <input type="date" id="send-later-date" aria-label="${esc(tr("Date"))}" min="${dayText(today)}" value="${dayText(new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1))}" />
          <input type="text" id="send-later-time" aria-label="${esc(tr("Time"))}" value="08:00" />
          <button class="save-draft-btn" id="send-later-own">${esc(tr(words.own))}</button>
        </div>
        <p class="menu-note" id="send-later-note" role="status">${esc(tr(words.note))}</p>`;
    },
    choose: (element) => send(times[Number(element.getAttribute("data-choose"))].at.toISOString()),
    opened: () => {
      const typed = menu.querySelector("#send-later-time");
      time = typed && timeField(typed, { rpc });
      menu.querySelector("#send-later-own")?.addEventListener("click", () => {
        const note = menu.querySelector("#send-later-note");
        if (!time.value) { time.refuse(); if (note) note.textContent = tr("Enter a time, for example {example}.", { example: time.example() }); return; }
        const at = new Date(`${menu.querySelector("#send-later-date").value}T${time.value}`), ahead = at - now();
        if (ahead >= TOO_SOON_MS && ahead <= YEAR_MS) { bound.close(); send(at.toISOString()); return; }
        if (note) note.textContent = tr("Choose a time that is still to come, within a year.");
      });
    }
  });
}
