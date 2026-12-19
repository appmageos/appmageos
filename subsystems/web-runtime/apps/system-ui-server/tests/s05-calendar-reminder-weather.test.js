// 2026-12-10 default s05 (voice): "Add lunch with Priya on Friday at one, remind me tomorrow at
// nine to send the deck, and tell me the weather for the weekend."
//  - the lunch was created at the current time, up to three times;
//  - the reminder went to a phone ("no phone or browser is connected");
//  - the weather was dropped or said as only "sunny";
//  - the reply added "I haven't sent a message to Priya, as you didn't ask me to."
import test from "node:test";
import assert from "node:assert/strict";
import { AgentCatalogue } from "../src/server/ai/catalogue/AgentCatalogue.js";
import { createCommandRegistry } from "../src/server/ai/commands/index.js";
import { voiceActionBudget, repeatedCreate, unaskedBlock } from "../src/server/ai/tools/AgentToolLoop.js";

const catalogue = await new AgentCatalogue().load();
const registry = createCommandRegistry({ catalogue });
const LINE = "Add lunch with Priya on Friday at one, remind me tomorrow at nine to send the deck, and tell me the weather for the weekend.";

test("calendar create never makes up a time: no start is refused, a phrase is refused, end follows start", async () => {
  const missing = await registry.resolve({ cmd: "calendar create", args: { title: "Lunch with Priya", when: "Friday at one" } });
  assert.equal(missing.result?.code, "INVALID_ARGS");
  assert.ok(missing.result.problems.some((p) => p.startsWith("start:")));
  assert.ok(missing.result.problems.some((p) => p.startsWith("when: not taken")), "the name it was given under is said");
  const phrase = await registry.resolve({ cmd: "calendar create", args: { title: "Lunch with Priya", start: "Friday at 1pm" } });
  assert.equal(phrase.result?.code, "INVALID_ARGS");
  const ok = await registry.resolve({ cmd: "calendar create", args: { title: "Lunch with Priya", start: "2026-12-11T13:00:00+05:30" } });
  const params = ok.ops[0].args.params;
  assert.equal(params.startAtUtc, "2026-12-11T07:30:00.000Z");
  assert.equal(params.endAtUtc, "2026-12-11T08:30:00.000Z", "an hour after start, not two hours from now");
  const day = await registry.resolve({ cmd: "calendar create", args: { title: "Holiday", start: "2026-12-25", allDay: true } });
  assert.equal(day.ops[0].args.params.startDate, "2026-12-25");
});

test("calendar remind is a desktop notification at the time, with no device", async () => {
  const out = await registry.resolve({ cmd: "calendar remind", args: { text: "Send the deck", start: "2026-12-11T09:00:00+05:30" } });
  assert.equal(out.ops[0].args.method, "CalendarRpc.createEvent");
  assert.deepEqual(out.ops[0].args.params.reminders, [{ method: "os_notification", minutesBefore: 0, providerManaged: false }]);
  assert.equal(out.ops[0].args.params.startAtUtc, "2026-12-11T03:30:00.000Z");
  // A time without an offset is this machine's local time, not UTC (test VM take h: lunch at one stored as 13:00 UTC).
  const local = await registry.resolve({ cmd: "calendar remind", args: { text: "Send the deck", start: "2026-12-11T09:00:00" } });
  assert.equal(local.ops[0].args.params.startAtUtc, new Date(2026, 11, 11, 9, 0, 0).toISOString());
  assert.equal((await registry.resolve({ cmd: "calendar remind", args: { text: "Send the deck", start: "tomorrow at nine" } })).result?.code, "INVALID_ARGS");
  // Found for the words, and the phone is not.
  const found = catalogue.find("remind me tomorrow at nine to send the deck", { limit: 5, guides: 0 }).entries.map((e) => e.id);
  assert.ok(found.includes("cmd:calendar remind"), found.join(", "));
  assert.ok(!found.includes("rpc:ConnectedDevicesRpc.send"), found.join(", "));
});

test("the weather is its own read, found for the words", () => {
  const found = catalogue.find("tell me the weather for the weekend", { limit: 5, guides: 0 }).entries.map((e) => e.id);
  assert.equal(found[0], "rpc:WeatherRpc.forecast", found.join(", "));
});

test("a three-sentence or three-clause request gets an action for each part", () => {
  assert.equal(voiceActionBudget(LINE), 4);
  assert.equal(voiceActionBudget("Add lunch with Priya on Friday at one to my calendar. Remind me tomorrow at nine to send the deck. And tell me the weather for the weekend."), 4);
  assert.equal(voiceActionBudget("Pause the music"), 2);
});

test("a create that already worked this turn is not run again for the same title", () => {
  const scope = { turnRecord: [{ change: true, ok: true, call: { method: "CalendarRpc.createEvent", params: { title: "Lunch with Priya" } } }] };
  assert.match(repeatedCreate("os_rpc_call", { method: "CalendarRpc.createEvent", params: { title: "lunch with priya" } }, scope), /Done earlier in this turn/u);
  assert.equal(repeatedCreate("os_rpc_call", { method: "CalendarRpc.createEvent", params: { title: "Send the deck" } }, scope), null);
  assert.equal(repeatedCreate("os_rpc_call", { method: "CalendarRpc.createEvent", params: { title: "Lunch with Priya" } }, { turnRecord: [{ ...scope.turnRecord[0], ok: false }] }), null, "a failed one may be tried again");
});

test("a step blocked as not asked is left out of the reply; one blocked as wrong is not", () => {
  assert.equal(unaskedBlock("The user did not ask to send an email to Priya, only to add a calendar event and a reminder."), true);
  assert.equal(unaskedBlock("The event is scheduled for Thursday at 12:38 pm instead of Friday at 1 pm as requested."), false);
});

const OPEN_METEO = { daily: {
  time: ["2026-12-10", "2026-12-11", "2026-12-12", "2026-12-13", "2026-12-14"],
  weather_code: [2, 0, 0, 61, 3], temperature_2m_max: [28.4, 29, 29.6, 24.2, 26], temperature_2m_min: [17, 16.4, 17.2, 18, 17],
  precipitation_probability_max: [5, 0, 10, 60, 20] } };

test("the weekend's forecast says each day's sky, temperatures and rain", async () => {
  const { forecastDays, pickDays, describeDay, weatherForecast, desktopPlace } = await import("../src/server/helpers/weather-forecast.js");
  assert.deepEqual(pickDays(OPEN_METEO.daily.time, "weekend"), ["2026-12-12", "2026-12-13"]);
  const days = forecastDays(OPEN_METEO, "weekend");
  assert.equal(describeDay(days[0]), "Saturday 12 Dec: clear, 30°/17°C, rain 10%");
  assert.equal(describeDay(days[1]), "Sunday 13 Dec: light rain, 24°/18°C, rain 60%");
  const urls = [];
  const fetch = async (url) => { urls.push(url); return { ok: true, json: async () => OPEN_METEO }; };
  const place = desktopPlace({ widgets: [{ type: "clock", showWeather: true, latitude: 17.385, longitude: 78.4867, location: "Hyderabad" }] });
  const { WeatherSource } = await import("../src/server/helpers/weather-source.js");
  const source = new WeatherSource({ fetch, env: {}, isDev: async () => false });
  const out = await weatherForecast({ when: "weekend", source, desktop: place });
  assert.equal(out.place, "Hyderabad");
  assert.match(out.text, /^Saturday 12 Dec: clear.*; Sunday 13 Dec: light rain/u);
  assert.equal(out.say, "Saturday clear, 30°; Sunday light rain, 24°, 60% chance of rain");
  assert.equal(urls.length, 1, "the desktop's own place needs no lookup");
  assert.match(urls[0], /latitude=17\.385&longitude=78\.4867/u);
});

test("what a reminder is to say is not a request: the reply is not pushed to say the deck was not sent", async () => {
  const { claimCheck, recordOf, callOf } = await import("../src/server/ai/tools/ClaimCheck.js");
  const ran = (params) => recordOf("os_rpc_call", "local-write", { ok: true, dispatched: true, result: { id: "e1" } }, "rpc:CalendarRpc", "os_rpc_call calendarrpc.createevent", callOf("os_rpc_call", { method: "CalendarRpc.createEvent", params }));
  const record = [ran({ title: "Lunch with Priya" }), ran({ title: "Send the deck" })];
  const reply = "I have added lunch with Priya for Friday at one and set your reminder to send the deck tomorrow at nine.";
  assert.equal(claimCheck(reply, record, { said: LINE }), null);
  const real = claimCheck("I have added lunch with Priya for Friday at one.", [record[0]], { said: "Add lunch with Priya on Friday at one and send Priya the deck" });
  assert.match(real?.reason || "", /asked to send/u, "a real send is still asked for");
});

test("a reply that only says it checked the weather is sent back with what the forecast said", async () => {
  const { claimCheck, recordOf } = await import("../src/server/ai/tools/ClaimCheck.js");
  const read = recordOf("os_rpc_call", "read", { ok: true, dispatched: true, result: { ok: true, say: "Saturday light drizzle, 29°; Sunday heavy drizzle, 29°, 69% chance of rain" } }, "rpc:WeatherRpc", "os_rpc_call weatherrpc.forecast");
  const out = claimCheck("I scheduled lunch, set your reminder, and checked the weekend weather for you.", [read], { said: LINE });
  assert.match(out?.note || "", /Saturday light drizzle, 29°/u);
  assert.equal(claimCheck("The weekend is light drizzle on Saturday and heavy drizzle on Sunday.", [read], { said: LINE }), null);
});

test("the forecast a reply left out is added to it, the rest kept", async () => {
  const { withUntoldAnswers, recordOf } = await import("../src/server/ai/tools/ClaimCheck.js");
  const read = recordOf("os_rpc_call", "read", { ok: true, dispatched: true, result: { ok: true, say: "Saturday fog, 29°; Sunday showers, 29°, 69% chance of rain" } }, "rpc:WeatherRpc", "os_rpc_call weatherrpc.forecast");
  assert.equal(withUntoldAnswers("Lunch with Priya is added, and I checked the weekend weather", [read]),
    "Lunch with Priya is added, and I checked the weekend weather. Saturday fog, 29°; Sunday showers, 29°, 69% chance of rain.");
  assert.equal(withUntoldAnswers("Saturday looks foggy and Sunday has showers.", [read]), "Saturday looks foggy and Sunday has showers.");
});

// b2 on the default VM 2026-12-10: "calendar update" given the event's own field names (startAtUtc) dropped them and
// sent an empty change, which the reviewer blocked; a name the command does not take is refused, naming it
test("a value under a name the command does not take is refused, not dropped", async () => {
  const wrong = await registry.resolve({ cmd: "calendar update", args: { eventId: "e1", when: "tomorrow", duration: 60 } });
  assert.equal(wrong.result?.code, "INVALID_ARGS");
  assert.match(wrong.result.problems.join(" "), /when, duration: not taken/u);
  const right = await registry.resolve({ cmd: "calendar update", args: { eventId: "e1", start: "2026-12-12T10:00", end: "2026-12-12T11:00" } });
  assert.deepEqual(Object.keys(right.ops[0].args.params.patch), ["startAtUtc", "endAtUtc"]);
});

// b2 on the default VM 2026-12-11: the refusal cost a step; the event's own field names are the command's start and end
test("calendar update takes the event's own field names for its start and end", async () => {
  const out = await registry.resolve({ cmd: "calendar update", args: { eventId: "e1", startAtUtc: "2026-12-13T04:30:00.000Z", endAtUtc: "2026-12-13T05:30:00.000Z" } });
  assert.equal(out.result?.code, undefined, JSON.stringify(out.result));
  assert.deepEqual(out.ops[0].args.params.patch, { startAtUtc: "2026-12-13T04:30:00.000Z", endAtUtc: "2026-12-13T05:30:00.000Z" });
  const both = await registry.resolve({ cmd: "calendar update", args: { eventId: "e1", start: "2026-12-13T04:30:00.000Z", startAtUtc: "2026-12-14T04:30:00.000Z" } });
  assert.equal(both.ops[0].args.params.patch.startAtUtc, "2026-12-13T04:30:00.000Z", "the command's own name wins");
});
