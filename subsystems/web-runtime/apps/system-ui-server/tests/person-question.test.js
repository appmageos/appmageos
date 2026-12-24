// A question for the person at this computer about a remote device. Whoever asks must be able to
// tell "Don't allow" from "nobody saw it" (locked screen, no desktop, behind another dialog).
import test from "node:test";
import assert from "node:assert/strict";
import { askPerson } from "../src/server/desktop/PersonQuestion.js";
import { createDeviceConsentPrompter } from "../src/server/devices/trust/DeviceConsentPrompt.js";
import { createRemoteCameraPrompter } from "../src/server/helpers/os-config/RemoteCamera.js";

function desktop({ opened = {}, end = null, openError = null, showLater = false } = {}) {
  const seen = { requests: [], forgotten: [] };
  let resolve, watch;
  const windows = {
    awaitTransientResult: () => new Promise((r) => { resolve = r; }),
    forgetTransientResult: (id) => seen.forgotten.push(id),
    observeTransients: (fn) => { watch = fn; return () => { watch = null; }; },
    openTransientSurface: async (request) => {
      seen.requests.push(request);
      if (openError) throw openError;
      setTimeout(() => { if (showLater) watch?.("open", { requestId: request.requestId }); resolve(end); }, 5);
      return { success: true, ...opened };
    },
  };
  return { appServer: { getService: async (name) => (name === "DesktopWindowService" ? windows : null) }, seen, watching: () => Boolean(watch) };
}
const text = () => ({ title: "T", message: "M" });
const notShown = { code: "QUESTION_NOT_SHOWN" };

test("the person's answer; anything but Allow on a shown question is a refusal", async () => {
  assert.equal(await askPerson(desktop({ end: { reason: "action", action: "allow" } }).appServer, text), "allow");
  assert.equal(await askPerson(desktop({ end: { reason: "action", action: "deny" } }).appServer, text), "deny");
  for (const reason of ["escape", "timeout", "dismissed"]) assert.equal(await askPerson(desktop({ end: { reason } }).appServer, text), "deny", reason);
});

test("a question nobody could see is no answer", async () => {
  await assert.rejects(askPerson({ getService: async () => null }, text), notShown);
  await assert.rejects(askPerson(desktop({ openError: Object.assign(new Error("locked"), { code: "SESSION_LOCKED" }) }).appServer, text), notShown);
  await assert.rejects(askPerson(desktop({ opened: { queued: true }, end: { reason: "timeout" } }).appServer, text), notShown);
  await assert.rejects(askPerson(desktop({ opened: { queued: true }, end: { reason: "host-unavailable" } }).appServer, text), notShown);
});

test("a question that waited behind another dialog and was then shown counts", async () => {
  const d = desktop({ opened: { queued: true }, showLater: true, end: { reason: "timeout" } });
  assert.equal(await askPerson(d.appServer, text), "deny");
  assert.equal(d.watching(), false, "stops watching");
  assert.equal(d.seen.forgotten.length, 1);
});

test("the device and webcam questions stay humanOnly with Don't allow as the default, and pass 'not shown' on", async () => {
  for (const [create, request, title] of [
    [createDeviceConsentPrompter, { deviceName: "Phone", ownerEmail: "a@example.test", platform: "android", keyStrength: "strongbox", uses: ["desktop"] }, "Pair this device?"],
    [createRemoteCameraPrompter, { sessionId: "s-123456789" }, "Use a phone camera as this computer's webcam?"],
  ]) {
    const d = desktop({ end: { reason: "action", action: "allow" } });
    const said = await create(d.appServer)(request);
    assert.equal(said.answer ?? said, "allow");
    const { props, component, lane } = d.seen.requests[0];
    assert.deepEqual([component, lane, props.humanOnly, props.title], ["dialog", "modal", true, title]);
    assert.deepEqual(props.actions.map((a) => [a.id, Boolean(a.primary)]), [["deny", true], ["allow", false]]);
    await assert.rejects(create({ getService: async () => null })(request), notShown);
  }
});
