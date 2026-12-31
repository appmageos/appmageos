import test from "node:test";
import assert from "node:assert/strict";
import { launchThread } from "../src/client/components/OsAgentApp.js";

// a0b (2026-12-10): opening the Assistant landed on an earlier finished chat. A plain launch opens a new chat; the
// last conversation only while it is still working or waiting on the person.
test("a plain launch opens a new chat unless the last conversation is busy", () => {
  const fresh = () => "t-new";
  const last = { threadId: "t-old" };
  assert.equal(launchThread({ lastThreadId: "t-old", last, lastStatus: { status: "idle" } }, fresh), "t-new");
  assert.equal(launchThread({ lastThreadId: "t-old", last, lastStatus: { status: "generating" } }, fresh), "t-old");
  assert.equal(launchThread({ lastThreadId: "t-old", last, lastStatus: { status: "pendingApproval" } }, fresh), "t-old");
  assert.equal(launchThread({ lastThreadId: "t-old", last: { ...last, archived: true }, lastStatus: { status: "generating" } }, fresh), "t-new");
  assert.equal(launchThread({ lastThreadId: "t-old", last: { ...last, draft: "Dear" }, lastStatus: { status: "idle" } }, fresh), "t-old", "something is written there and not sent");
  assert.equal(launchThread({}, fresh), "t-new");
});
