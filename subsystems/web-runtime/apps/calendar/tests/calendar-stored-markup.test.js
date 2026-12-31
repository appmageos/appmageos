// Event and calendar fields come from remote accounts and invitations. None of them may run or inject
// markup in a Calendar pane, and only http(s)/mailto/tel links may open, through the OS's open-with routing.
import test from "node:test";
import assert from "node:assert/strict";
import { safeUrl, safeColor, descriptionText, descriptionHtml, openLink } from "../src/client/escape.js";
import { EventDetailModal } from "../src/client/components/EventDetailModal.js";
import { CalendarAgendaView } from "../src/client/components/CalendarAgendaView.js";
import { EventEditorModal } from "../src/client/components/EventEditorModal.js";

const IMG = '<img src=x onerror="globalThis.pwned=1">';
const SCRIPT = "<script>globalThis.pwned=1</script>";
const SVG = '<svg onload="globalThis.pwned=1"></svg>';
const BREAKOUT = '" onmouseover="globalThis.pwned=1" x="';
const HOSTILE_COLOR = 'red;" onmouseover="globalThis.pwned=1" x="';

/** Raw hostile markup that must never appear unescaped in what a pane writes to innerHTML. */
function assertInert(html) {
  assert.doesNotMatch(html, /<img src=x/iu, "an <img onerror> payload stays text");
  assert.doesNotMatch(html, /<script>/iu, "a <script> payload stays text");
  assert.doesNotMatch(html, /<svg onload/iu, "an SVG onload payload stays text");
  assert.doesNotMatch(html, /"\s*onmouseover=/iu, "no payload breaks out of an attribute");
  assert.doesNotMatch(html, /href="\s*(javascript|data|file):/iu, "no unsafe link is clickable");
}

/** Minimal element: remembers innerHTML, hands out one stub per selector, records handlers. */
function element() {
  const children = new Map();
  return { innerHTML: "", style: {}, dataset: {}, value: "", checked: false, onclick: null,
    querySelector(selector) { if (!children.has(selector)) children.set(selector, element()); return children.get(selector); },
    querySelectorAll() { return []; }, addEventListener() {}, removeEventListener() {}, appendChild() {}, remove() {},
    setAttribute() {}, getAttribute() { return null; }, focus() {}, contains() { return false; },
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } } };
}

function withDocument(callback) {
  const prior = { document: globalThis.document, window: globalThis.window };
  const created = [];
  globalThis.document = { querySelector: () => null, createElement: () => { const el = element(); created.push(el); return el; },
    body: { appendChild() {} }, addEventListener() {}, removeEventListener() {}, documentElement: { lang: "en" } };
  globalThis.window = { Logger: class { info() {} warn() {} error() {} debug() {} }, innerWidth: 1280, innerHeight: 800, scrollX: 0, scrollY: 0,
    addEventListener() {}, removeEventListener() {} };
  try { return callback(created); } finally { globalThis.document = prior.document; globalThis.window = prior.window; }
}

function hostileOccurrence() {
  return {
    id: "evt-1", occurrenceId: "evt-1", calendarId: "cal-1", allDay: false,
    startAtUtc: "2026-12-12T10:00:00Z", endAtUtc: "2026-12-12T11:00:00Z",
    title: `Standup ${IMG}${BREAKOUT}`, location: `Room ${SVG}`,
    description: `<p>Agenda</p>${SCRIPT}<a href="javascript:globalThis.pwned=1">click</a> see https://example.com/agenda. ${IMG} &lt;img src=x onerror=alert(1)&gt;`,
    organizerEmail: "org@example.invalid", organizerName: `Boss ${SCRIPT}`,
    attendees: [{ email: `x${BREAKOUT}@example.invalid`, displayName: `Guest ${IMG}`, responseStatus: `accepted${BREAKOUT}` }],
    conference: { joinUrl: "javascript:globalThis.pwned=1" }
  };
}
const hostileCalendars = [{ id: "cal-1", name: `Team ${SVG}`, color: HOSTILE_COLOR }];

test("safeUrl allows only http(s), mailto and tel; javascript:, data: and file: are refused", () => {
  for (const url of ["https://example.com/a?b=1", "http://example.com", "mailto:ada@example.invalid", "tel:+15550100"]) assert.equal(safeUrl(url), url);
  for (const url of ["javascript:alert(1)", " JaVaScRiPt:alert(1)", "java\tscript:alert(1)", "data:text/html,<script>1</script>",
    "file:///etc/passwd", "vbscript:x", "https:\\\\evil", "//evil.example", "https://exa mple.com", ""]) assert.equal(safeUrl(url), "", url);
});

test("safeColor keeps real colours and replaces anything that could leave the style attribute", () => {
  for (const color of ["#3b82f6", "#abc", "rgb(1, 2, 3)", "hsla(10, 20%, 30%, 0.5)", "teal"]) assert.equal(safeColor(color), color);
  for (const color of [HOSTILE_COLOR, "red; background:url(https://x)", "expression(alert(1))", "", null]) assert.equal(safeColor(color), "#3b82f6");
});

test("an HTML description renders as text with only safe links clickable", () => {
  assert.equal(descriptionText("<p>Hi&nbsp;<b>there</b></p><script>bad()</script>&lt;img&gt;"), "Hi there\n<img>");
  const html = descriptionHtml(hostileOccurrence().description);
  assertInert(html);
  assert.match(html, /<a href="https:\/\/example\.com\/agenda" class="calendar-desc-link" data-url="https:\/\/example\.com\/agenda"/u);
  assert.match(html, /&lt;img src=x onerror=/u, "an entity-encoded payload is shown literally");
  assert.doesNotMatch(html, /Agenda<\/p>/u, "description tags are not shown as raw HTML");
});

test("event detail modal writes hostile event and calendar fields as inert text", () => {
  withDocument((created) => {
    EventDetailModal.show(hostileOccurrence(), { state: { calendars: hostileCalendars, use24h: true }, rpc: async () => ({}) });
    const html = created[0].innerHTML;
    assertInert(html);
    assert.match(html, /Standup &lt;img src=x onerror=&quot;globalThis\.pwned=1&quot;&gt;/u, "the title shows literally");
    assert.match(html, /border-top:4px solid #3b82f6/u, "a hostile calendar colour falls back to the default");
  });
});

test("the join button opens only a safe URL, through DesktopAppRegistryRpc.openUrl", async () => {
  for (const [joinUrl, expected] of [["javascript:globalThis.pwned=1", []], ["https://meet.example.com/abc-defg", [["DesktopAppRegistryRpc.openUrl", { url: "https://meet.example.com/abc-defg" }]]]]) {
    const calls = [];
    await withDocument(async (created) => {
      EventDetailModal.show({ ...hostileOccurrence(), conference: { joinUrl } }, { state: { calendars: hostileCalendars, use24h: true }, rpc: async (...args) => { calls.push(args); return {}; } });
      created[0].querySelector("#btn-join-meet").onclick();
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    assert.deepEqual(calls, expected, joinUrl);
  }
});

test("openLink refuses unsafe schemes and routes safe ones through open-with", async () => {
  const calls = [];
  const rpc = async (...args) => { calls.push(args); return {}; };
  assert.equal(await openLink(rpc, "javascript:alert(1)"), false);
  assert.equal(await openLink(rpc, "data:text/html,x"), false);
  assert.equal(await openLink(rpc, "file:///etc/passwd"), false);
  assert.equal(await openLink(rpc, "tel:+15550100"), true);
  assert.deepEqual(calls, [["DesktopAppRegistryRpc.openUrl", { url: "tel:+15550100" }]]);
});

test("agenda view writes hostile event and calendar fields as inert text", () => {
  withDocument(() => {
    const view = new CalendarAgendaView({ state: {}, rpc: async () => ({}) });
    view.container = element();
    view.render({ occurrences: [hostileOccurrence()], calendars: hostileCalendars, use24h: true, selectedOccurrenceId: null });
    assertInert(view.container.innerHTML);
    assert.match(view.container.innerHTML, /border-inline-start-color: #3b82f6/u);
  });
});

test("event editor escapes an email-only attendee chip and hostile form values", () => {
  withDocument((created) => {
    const store = { state: { calendars: hostileCalendars }, getDefaultCalendarId: () => "cal-1", rpc: async () => ({}) };
    try {
      EventEditorModal.show({ title: `T ${IMG}`, attendees: [{ email: `${IMG}@example.invalid` }], startDate: `2026-12-12${BREAKOUT}` }, store);
    } catch { /* later bindings need a real DOM; the markup is already written */ }
    const backdrop = created[0];
    assertInert(backdrop.innerHTML);
    assertInert(backdrop.querySelector("#attendees-chip-box").innerHTML);
    assert.match(backdrop.querySelector("#attendees-chip-box").innerHTML, /&lt;img src=x/u, "the attendee chip was rendered");
  });
});
