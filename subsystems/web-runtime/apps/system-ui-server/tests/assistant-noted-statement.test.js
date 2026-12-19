// "Just keep it in mind, nothing to book yet": a statement to remember gets a short
// acknowledgement and is kept in memory; nothing is searched, booked or written (2026-12-10 test VM,
// showcase b3 venue: the Assistant searched the calendar and projects, tried a calendar event, wrote
// ~/Assistant/tally_launch.md and replied "I only got part of that done").
import { test } from "node:test";
import assert from "node:assert/strict";

const quiet = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
const VENUE = "For the Tally launch evening on 3 February we're going with Harbourline Hall in Indiranagar: ₹42,000 for the venue, it has parking and fits our 80 guests. That's decided; just keep it in mind, nothing to book yet.";

test("a statement to keep in mind is noted, not acted on", async () => {
  const { notedLine } = await import("../src/server/ai/TurnHints.js");
  for (const said of [
    VENUE,
    "Just so you know, Priya's flight lands at 6 on Friday.",
    "FYI the plumber is coming on Tuesday morning.",
    "Remember that my locker code is the one on the blue card.",
    "Note that the client prefers calls after 4 pm. Nothing to do for now.",
  ]) assert.match(notedLine(said), /^\[Noted\]/u, said);
  // Memory on: the conversation keeps it; off: only this conversation does.
  assert.match(notedLine(VENUE, { memory: true }), /memory search finds it later/u);
  assert.match(notedLine(VENUE, { memory: false }), /only in this conversation/u);
});

test("a request is not a statement to note", async () => {
  const { notedLine } = await import("../src/server/ai/TurnHints.js");
  for (const said of [
    "Remind me tomorrow at 9 to call the venue.",
    "Remember to book Harbourline Hall for 3 February.",
    "Just so you know, I'm out Friday, so please move my 10 am meeting.",
    "Keep it in mind and add it to my calendar.",
    "Can you remember what the venue cost?",
    "From now on remember to use dark mode.",
    "Save this to my notes: the venue is Harbourline Hall.",
    "What did we decide about the venue?",
  ]) assert.equal(notedLine(said), "", said);
});

test("the turn for a statement to note carries the note and no command hints", async () => {
  const { default: AIAgentService } = await import("../src/server/services/AIAgentService.js");
  const { PROFILES } = await import("../src/server/ai/tools/AgentProfiles.js");
  const svc = new AIAgentService({ getService: async () => null, io: { emit: () => {} } }, {});
  svc.log = quiet;
  const lookup = await svc._storedTurnContext([], VENUE, { profile: PROFILES.text, memoryOn: true });
  assert.ok(lookup && /\[Noted\]/u.test(lookup.block), JSON.stringify(lookup));
  assert.deepEqual(lookup.ids, []);
  assert.doesNotMatch(lookup.block, /May fit/u);
});

test("acknowledging a statement to keep in mind is not a claim to check", async () => {
  const { claimCheck } = await import("../src/server/ai/tools/ClaimCheck.js");
  // The acknowledgement was sent back to act on (no command made that change), and the turn went on to
  // search the calendar, try an event and write a file.
  assert.equal(claimCheck("I've noted that: Harbourline Hall in Indiranagar on 3 February, ₹42,000. Nothing is booked.", [], { said: VENUE }), null);
  assert.equal(claimCheck("Got it, I have made a note of Priya's flight on Friday.", [], { said: "Just so you know, Priya's flight lands at 6 on Friday." }), null);
  // A reply that says it did more than note it is still checked.
  assert.ok(claimCheck("I've booked Harbourline Hall for 3 February.", [], { said: VENUE }));
  assert.ok(claimCheck("I've added the launch to your calendar.", [], { said: VENUE }));
  // An ordinary request is checked as before.
  assert.ok(claimCheck("I've noted it and turned on do not disturb.", [], { said: "turn on do not disturb" }));
});

// 2026-12-10 test VM: "Notes for the Tally launch evening ... Venue still to pick. Just note these venue requirements,
// nothing to do now." was not taken as a statement to note: "I've noted..." was sent back as an unbacked change, the
// turn then wrote ~/Assistant/tally_launch_requirements.md and "I have saved your requirements to a file" was replaced
// with "I only got part of that done", because two projects_read calls that failed counted as failed changes.
const NOTES = "Notes for the Tally launch evening on 3 February: the venue should be in Indiranagar, venue and catering budget ₹1,80,000, the venue needs parking, and the venue must fit 80 guests. Venue still to pick. Just note these venue requirements, nothing to do now.";

test("'just note', 'nothing to do now' and 'no action needed' are statements to note", async () => {
  const { notedLine } = await import("../src/server/ai/TurnHints.js");
  for (const said of [
    NOTES,
    "The courier comes on Thursday between 2 and 4. Nothing to do now.",
    "Our office wifi password changes every quarter, no action needed.",
    "Just a note: the dentist moved to the second floor.",
    "Make a mental note: Arjun is allergic to peanuts.",
  ]) assert.match(notedLine(said), /^\[Noted\]/u, said);
  for (const said of [
    "Note down the venue requirements in a file.",
    "Make a note in my notes app: the venue is Harbourline Hall.",
    "Nothing to do now, but remind me at 5 to call the venue.",
  ]) assert.equal(notedLine(said), "", said);
});

test("a read that failed is not a failed change: a turn whose only change was a file it wrote is not 'part done'", async () => {
  const { claimCheck, recordOf } = await import("../src/server/ai/tools/ClaimCheck.js");
  const failedRead = (op) => recordOf("projects_read", null, { ok: false, error: `Unknown Projects read operation '${op}'.` }, "projects_read", "projects read", null);
  assert.equal(failedRead("list").change, false);
  const wrote = recordOf("write_file", null, { path: "/home/u/Assistant/tally_launch_requirements.md", bytesWritten: 200 }, "write_file", "files write", { method: "write_file", params: { path: "/home/u/Assistant/tally_launch_requirements.md" } });
  const record = [failedRead("list"), failedRead("operations"), wrote];
  assert.equal(claimCheck("I have saved your Tally launch requirements to a file in your Assistant folder.", record, { said: NOTES }), null);
  // The acknowledgement alone is not sent back either.
  assert.equal(claimCheck("Got it, I've noted those venue requirements for the Tally launch evening.", [], { said: NOTES }), null);
});
