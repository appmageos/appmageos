// Spec: docs/usage.md (video meeting link; saving). The real editor and model; the page's elements are stand-ins.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEditorModal } from "../src/client/components/EventEditorModal.js";
import { CalendarModel } from "../src/client/CalendarModel.js";
import GoogleProvider from "../../system-ui-server/src/server/accounts/providers/GoogleProvider.js";

function element() {
  const children = new Map();
  return { innerHTML: "", textContent: "", style: {}, dataset: {}, value: "", checked: false, focused: 0,
    querySelector(selector) { if (!children.has(selector)) children.set(selector, element()); return children.get(selector); },
    querySelectorAll: () => [], appendChild() {}, remove() { this.removed = true; }, setAttribute() {}, getAttribute: () => null, focus() { this.focused += 1; }, scrollIntoView() {}, addEventListener() {} };
}
const calendars = [{ id: "local", name: "Local", providerType: "local", guestNotices: null }];

/** Opens the editor, lets `act` change fields, saves; what the save sent and what the page then says. */
async function editor(initial, act, { refuse = null } = {}) {
  const prior = globalThis.document, saved = [], root = element();
  globalThis.document = { querySelector: () => null, createElement: () => root, body: { appendChild() {} }, addEventListener() {}, removeEventListener() {} };
  try {
    EventEditorModal.show(initial, { state: { calendars }, getDefaultCalendarId: () => "local", t: (key) => `«${key}»`, execute: async (...call) => { if (refuse) throw refuse; saved.push(call); } });
    const at = (id) => root.querySelector(id);
    Object.assign(at("#event-calendar"), { value: "local" });
    at("#event-start-date").value = "2031-03-14"; at("#event-end-date").value = "2031-03-14"; at("#event-start-time").value = "09:00"; at("#event-end-time").value = "10:00";
    at("#event-repeat").value = "none"; at("#event-reminder").value = "10";
    at("#event-add-meet").checked = Boolean(initial.conference); at("#event-meet-url").value = initial.conference?.joinUrl || "";
    await act?.(at);
    await at("#event-editor-form").onsubmit({ preventDefault() {} });
    return { at, saved, input: saved[0]?.[1], html: root.innerHTML };
  } finally { globalThis.document = prior; }
}

test("no meeting link is made up: switching it on leaves the field empty, and saving asks for the link", async () => {
  const { at, saved, html } = await editor({}, (find) => { find("#event-add-meet").checked = true; find("#event-add-meet").onchange(); });
  assert.equal(at("#event-meet-url").value, "");
  assert.deepEqual([saved, at("#meet-url-error").style.display], [[], "block"]);
  assert.ok(!/Generate/u.test(html));
});

test("a link the person has is kept, whoever's meeting it is; what is no link is not saved", async () => {
  const save = (url) => editor({}, (find) => { find("#event-add-meet").checked = true; find("#event-meet-url").value = url; });
  assert.equal((await save("https://meet.example.org/r/42?pwd=a.b")).input.conferenceUrl, "https://meet.example.org/r/42?pwd=a.b");
  assert.equal((await save("zoom.us/j/123")).input.conferenceUrl, "https://zoom.us/j/123");
  for (const wrong of ["tomorrow", "javascript:alert(1)", "https://", "not a link.org"]) assert.deepEqual((await save(wrong)).saved, [], wrong);
  const stored = await editor({ id: "e1", calendarId: "local", conference: { joinUrl: "https://meet.google.com/abc-defg-hij" } });
  assert.equal(stored.input.conferenceUrl, undefined, "a link that wasn't changed is not sent");
});

test("a pasted link survives the way to Google and back", () => {
  const google = new GoogleProvider(), model = Object.create(CalendarModel.prototype);
  const { conference } = model.eventFields({ conferenceUrl: "https://zoom.us/j/123" }, { creating: false });
  const sent = google._canonicalToGoogleEvent({ conference });
  assert.equal(google._googleEventToCanonical({ id: "g", start: { date: "2031-03-14" }, end: { date: "2031-03-15" }, ...sent }).conference.joinUrl, "https://zoom.us/j/123");
  assert.equal(google._googleEventToCanonical({ id: "g", start: { date: "2031-03-14" }, end: { date: "2031-03-15" }, ...google._canonicalToGoogleEvent({ conference: null }) }).conference, null);
});

test("an end before the start is said under the times, inside the dialog, and nothing is sent", async () => {
  const { at, saved, html } = await editor({}, (find) => { find("#event-end-time").value = "08:00"; });
  assert.deepEqual([saved, at("#event-time-error").style.display, at("#event-end-time").focused], [[], "block", 1]);
  assert.ok(html.indexOf('id="event-time-error"') > html.indexOf('id="event-end-time"') && html.indexOf('id="event-time-error"') < html.indexOf('id="event-location"'));
  const days = await editor({ allDay: true }, (find) => { find("#event-allday").checked = true; find("#event-end-date").value = "2031-03-13"; });
  assert.deepEqual([days.saved, days.at("#event-time-error").style.display, days.at("#event-end-date").focused], [[], "block", 1]);
});

test("a time typed as digits is that time, and what is no time is said and not saved", async () => {
  const { input } = await editor({}, (find) => { find("#event-start-time").value = "930a"; find("#event-end-time").value = "1130p"; });
  assert.deepEqual([input.start, input.end], [new Date(2031, 2, 14, 9, 30).toISOString(), new Date(2031, 2, 14, 23, 30).toISOString()]);
  const { at, saved } = await editor({}, (find) => { find("#event-end-time").value = "9:75"; });
  assert.deepEqual([saved, at("#event-time-error").style.display, at("#event-time-error").textContent, at("#event-end-time").focused], [[], "block", "«Enter a time, for example {example}.»", 1]);
});

test("a refused save says so in the person's language, never the raw error, and keeps the dialog", async () => {
  const { at } = await editor({}, null, { refuse: new Error("SQLITE_FULL: database or disk is full") });
  assert.equal(at("#event-save-error").textContent, "«The event wasn't saved. Check what you entered and try again.»");
  assert.equal(at("#event-save-error").style.display, "block");
});

test("moving the start keeps the event's length", async () => {
  const { input } = await editor({}, (find) => {
    find("#event-start-date").onchange(); // the page's elements got their values after the dialog was built
    find("#event-start-date").value = "2031-03-15"; find("#event-start-time").value = "23:30"; find("#event-start-time").onchange();
  });
  assert.deepEqual([input.start, input.end], [new Date(2031, 2, 15, 23, 30).toISOString(), new Date(2031, 2, 16, 0, 30).toISOString()]);
});

test("Escape closes the dialog until something was entered", async () => {
  const prior = globalThis.document;
  const open = () => { const root = element(); globalThis.document = { querySelector: () => null, createElement: () => root, body: { appendChild() {} } }; EventEditorModal.show({}, { state: { calendars }, getDefaultCalendarId: () => "local", t: (key) => key }); return root; };
  try {
    const escape = { key: "Escape", stopPropagation() {} };
    const untouched = open(), typed = open();
    untouched.onkeydown(escape);
    typed.querySelector("#event-editor-form").oninput();
    typed.onkeydown(escape);
    assert.deepEqual([untouched.removed, typed.removed], [true, undefined]);
  } finally { globalThis.document = prior; }
});
