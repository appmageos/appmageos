// The outcome card a finished Assistant phone call leaves in its conversation.
import test from "node:test";
import assert from "node:assert/strict";
import { normalizeOutcome, callOutcomeHtml } from "../src/client/components/callOutcomeCard.js";

const t = (k) => k;

test("the card shows the target, status, summary, facts, what was agreed and kept off, and follow-ups", () => {
  const html = callOutcomeHtml({
    target: { label: "Clinic" }, status: "achieved", durationSec: 95, attempts: 2, summary: "Booked for Tuesday.",
    facts: [{ label: "Reference", value: "55821" }], commitments: ["Tuesday 10:30"], blocked: ["a code"], followUps: ["Add it to my calendar"],
  }, t);
  assert.match(html, /<figure class="aga-call-outcome" data-status="achieved"/u);
  assert.match(html, /Clinic/u);
  assert.match(html, /Done/u);
  assert.match(html, /1:35/u);
  assert.match(html, /2 attempts/u);
  assert.match(html, /<dt>Reference<\/dt>\s*<dd data-i18n-skip>55821<\/dd>/u);
  assert.match(html, /Agreed for you[\s\S]*Tuesday 10:30/u);
  assert.match(html, /Kept off the call[\s\S]*a code/u);
  assert.match(html, /data-followup="Add it to my calendar"/u);
});

test("everything from the call is escaped", () => {
  const html = callOutcomeHtml({ target: { label: "<img src=x onerror=1>" }, status: "partial", summary: "<script>x</script>", facts: [{ label: "a\"b", value: "<b>" }], followUps: ["\" onclick=\"x"] }, t);
  assert.doesNotMatch(html, /<img|<script|<b>|" onclick/u);
  assert.match(html, /&lt;script&gt;/u);
});

test("an unknown status is not a card, and a missing outcome renders nothing harmful", () => {
  assert.equal(normalizeOutcome({ status: "weird" }), null, "not an outcome: the message shows its text instead");
  assert.equal(callOutcomeHtml({ status: "weird" }, t), "");
  assert.match(callOutcomeHtml({ status: "no-answer" }, t), /No answer/u);
  assert.equal(typeof callOutcomeHtml(null, t), "string");
});
