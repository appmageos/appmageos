// 2026-12-10 showcase s05: the voice panel's approval card showed "Method: CalendarRpc.updateEvent" on camera.
// The card shows the plain action; the method and its arguments are for the full window's folded Details. Built
// from the real tool inputs (AgentToolRegistry.formatInput / describeAction), not a hand-made string: a list in
// the arguments put a raw JSON line ("Priya",) on the card.
import { test } from "node:test";
import assert from "node:assert/strict";
import { AgentToolRegistry } from "../../system-ui-server/src/server/ai/tools/AgentToolRegistry.js";
import { voiceCardView } from "../src/client/components/voiceCard.js";

const registry = new AgentToolRegistry({}, { info() {}, warn() {}, error() {}, debug() {} });
const card = (args) => voiceCardView({ pendingApproval: { id: "a", toolName: "os_rpc_call", description: registry.describeAction("os_rpc_call", args), formattedInput: registry.formatInput("os_rpc_call", args) } }).approval;
const TECHNICAL = /Method|Params|Rpc\.|[{}[\]"]/u;

test("a single-action approval card says what it will do, with no method or raw arguments", () => {
  for (const args of [
    { method: "CalendarRpc.updateEvent", params: { eventId: "evt_1", patch: { start: "2026-12-11T15:00:00+05:30", end: "2026-12-11T16:00:00+05:30" } } },
    { method: "ChatRpc.sendMessage", params: { to: ["Priya"], text: "My 3pm moved to tomorrow" } },
    { method: "CalendarRpc.updateEvent", params: { id: "e1", attendees: ["Priya", "Arjun"], title: "Sync", options: { notify: [true] } } },
  ]) {
    const a = card(args);
    assert.doesNotMatch(a.title, /Method|Rpc\./u, a.title);
    assert.ok(a.title.length > 0);
    assert.doesNotMatch(a.detail, TECHNICAL, `${args.method}: ${a.detail}`);
  }
});

test("a plain line before the arguments is still shown", async () => {
  const { plainApprovalDetail } = await import("../src/client/components/voiceCard.js");
  assert.equal(plainApprovalDetail("Path: ~/Documents/notes.md"), "Path: ~/Documents/notes.md");
  assert.equal(plainApprovalDetail("Method: X.y\nParams: {\n  \"to\": [\n    \"Priya\"\n  ]\n}"), "");
});
