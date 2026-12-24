// A question on this computer's screen: the person's answer, or "could not ask". Before, a question nobody saw (no
// overlay, or an overlay that drew on no monitor) timed out as the person's refusal.
import test from "node:test";
import assert from "node:assert/strict";
import DesktopWindowService from "../src/server/services/DesktopWindowService.js";
import { showQuestion } from "../src/server/desktop/PersonQuestion.js";

/** The real service with a stand-in overlay host. */
function desktop(host) {
  const service = Object.create(DesktopWindowService.prototype);
  Object.assign(service, {
    log: { warn() {} }, transientGeneration: 0, activeTransientByLane: new Map(), transientModalQueue: [],
    transientTarget: () => host && { emit: (event, record) => { if (event === "transient-surface-open") setTimeout(() => host(service, record), 5); } },
    resolveTransientAnchor: async () => ({ x: 0, y: 0, width: 0, height: 0 }),
  });
  service.appServer = { io: { emit() {} }, getService: async () => service };
  return service;
}
const question = { props: { type: "choice" }, deadlineMs: 20_000 };
const notShown = (reason) => (error) => error.code === "QUESTION_NOT_SHOWN" && (!reason || error.reason === reason);

test("the person's answer is returned once the question is on the screen", async () => {
  const service = desktop(async (windows, { requestId, generation, mustShow }) => {
    assert.equal(mustShow, true);
    assert.deepEqual(await windows.noteTransientShown({ requestId, generation }), { success: true });
    await windows.triggerTransientAction({ requestId, generation, action: "allow" });
  });
  const ended = await showQuestion(service.appServer, question);
  assert.deepEqual([ended.reason, ended.action], ["action", "allow"]);
});

test("a question that is not reported on the screen ends as not shown, within about five seconds", async () => {
  const started = Date.now();
  await assert.rejects(showQuestion(desktop(() => {}).appServer, question), notShown("not-shown"));
  assert.ok(Date.now() - started < 7000);
});

test("a question on the screen has its whole time; closing it is an answer", async () => {
  const service = desktop(async (windows, { requestId, generation }) => {
    await windows.noteTransientShown({ requestId, generation });
    setTimeout(() => windows.closeTransientSurface({ requestId, generation, reason: "escape" }), 5600);
  });
  assert.equal((await showQuestion(service.appServer, question)).reason, "escape");
});

test("without a desktop or an overlay the question could not be asked", async () => {
  await assert.rejects(showQuestion(null, question), notShown());
  await assert.rejects(showQuestion(desktop(null).appServer, question), notShown());
});

test("a report for another opening does not count", async () => {
  const service = desktop((windows, { requestId, generation }) => windows.noteTransientShown({ requestId, generation: generation + 1 }));
  await assert.rejects(showQuestion(service.appServer, question), notShown("not-shown"));
});

test("a question that is taken back leaves the screen, and never opens when it waited behind another dialog", async () => {
  const seen = [];
  const service = desktop((windows, { requestId, generation }) => { seen.push(requestId); void windows.noteTransientShown({ requestId, generation }); });
  const first = showQuestion(service.appServer, question);
  while (!seen.length) await new Promise((resolve) => setTimeout(resolve, 2));
  const waiting = new AbortController();
  const second = showQuestion(service.appServer, { ...question, signal: waiting.signal });
  while (!service.transientModalQueue.length) await new Promise((resolve) => setTimeout(resolve, 2));
  waiting.abort();
  await assert.rejects(second, notShown());
  assert.deepEqual([service.transientModalQueue.length, service.activeTransientByLane.size], [0, 1]);
  const open = service.activeTransientByLane.get("modal");
  await service.closeTransientSurface({ requestId: open.requestId, generation: open.generation, reason: "escape" });
  assert.equal((await first).reason, "escape");
  assert.equal(seen.length, 1);

  const shown = new AbortController();
  const third = showQuestion(service.appServer, { ...question, signal: shown.signal });
  while (seen.length < 2) await new Promise((resolve) => setTimeout(resolve, 2));
  shown.abort();
  assert.equal((await third).reason, "taken-back");
  assert.equal(service.activeTransientByLane.size, 0);
});
