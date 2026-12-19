// b3 on a test VM (2026-12-11): a background venue helper told "Do not make any bookings or send any messages" had every
// change refused as unclear ("Nothing said before this says what 'it' or 'that' is"), so it never opened the venue
// page; "send any messages" there forbids, it doesn't ask for one
import test from "node:test";
import assert from "node:assert/strict";
import { unreferenced, unclearLine } from "../src/server/ai/TurnHints.js";

test("a prohibition does not make a request unclear; asking for any one still does", () => {
  const task = "Find a venue under ₹50,000 from venues.localhost:8481. Fetch the venue listings from that host. Do not make any bookings or send any messages.";
  assert.equal(unreferenced([], task), false);
  assert.equal(unclearLine([], task), "");
  assert.equal(unreferenced([], "Tidy my Downloads but don't delete any file"), false);
  assert.equal(unreferenced([], "never send any email for me"), false);
  assert.equal(unreferenced([], "delete a file in my folder"), true);
  assert.equal(unreferenced([], "send a message"), true);
  assert.equal(unreferenced([], "Never delete any file. Then delete a file in Downloads."), true);
});

// s07 on default (2026-12-11): the invoice helper's task said "send one message with contacts message, via email,
// listing each invoice ..."; its send was refused as unclear and it ended asking the person instead of sending.
test("sending one new message with its recipient or contents is clear; a bare one still asks", () => {
  assert.equal(unreferenced([], "Then find Mira's contact and send one message with contacts message, via email, listing each invoice with its total."), false);
  assert.equal(unreferenced([], "send an email to Mira saying the report is ready"), false);
  assert.equal(unreferenced([], "send a message"), true);
  assert.equal(unreferenced([], "forward an email to Mira"), true, "forwarding picks an existing one");
});
