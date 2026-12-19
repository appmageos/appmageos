// Background terminal tabs must show title changes (Claude Code / Codex
// spinners), so the server reads OSC 0/2 titles for every session.
import test from "node:test";
import assert from "node:assert/strict";
import PtySessionService from "../src/server/services/PtySessionService.js";

const make = () => {
  const events = [];
  const service = Object.create(PtySessionService.prototype);
  service.appServer = { io: { emit: (name, payload) => events.push([name, payload]) } };
  service.persistState = async () => {};
  return { service, events };
};

test("OSC 0 and 2 titles are announced per session, including split sequences", () => {
  const { service, events } = make();
  const session = { id: "s1", title: "bash", titleLocked: false, user: {} };
  service.noteOutputTitle(session, "output\x1b]0;⠋ Claude Code\x07more");
  service.noteOutputTitle(session, "\x1b]2;⠙ Claude");
  service.noteOutputTitle(session, " Code\x1b\\");
  clearTimeout(session.titlePersistTimer);
  assert.deepEqual(events.map(([, p]) => p.title), ["⠋ Claude Code", "⠙ Claude Code"]);
  assert.equal(events[0][0], "terminal:title");
  assert.equal(session.title, "⠙ Claude Code");
});

test("renamed (locked) tabs and unchanged titles emit nothing", () => {
  const { service, events } = make();
  const locked = { id: "s2", title: "Mine", titleLocked: true, user: {} };
  service.noteOutputTitle(locked, "\x1b]0;other\x07");
  const same = { id: "s3", title: "same", titleLocked: false, user: {} };
  service.noteOutputTitle(same, "\x1b]0;same\x07plain text");
  assert.equal(events.length, 0);
  assert.equal(locked.title, "Mine");
});
