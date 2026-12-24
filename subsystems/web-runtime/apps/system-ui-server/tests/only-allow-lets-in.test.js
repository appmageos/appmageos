// Only an answer that allows, chosen by the person, lets a device, a phone camera, a site or an app in. Every other
// answer and every other ending refuses, also one this code has never heard of.
import test from "node:test";
import assert from "node:assert/strict";
import { showQuestion } from "../src/server/desktop/PersonQuestion.js";
import { createDeviceConsentPrompter } from "../src/server/devices/trust/DeviceConsentPrompt.js";
import { createRemoteCameraPrompter, RemoteCameraConsent } from "../src/server/helpers/os-config/RemoteCamera.js";
import { createPermissionPrompter } from "../src/server/permissions/PermissionPrompt.js";
import { createSitePermissionPrompter, decideSitePermission } from "../src/server/permissions/SitePermissions.js";
import { DeviceTrust } from "../src/server/devices/trust/DeviceTrust.js";

const question = { props: { type: "choice", title: "Allow?", humanOnly: true }, deadlineMs: 60_000 };
const notShown = (reason) => (error) => error.code === "QUESTION_NOT_SHOWN" && (!reason || error.reason === reason);

/** A desktop where a question is seen and ends as given. `queued`: it waited behind another one; `opened`: and came up. */
function ending(end, { queued = false, opened = true } = {}) {
  const seen = { requests: [], watching: 0 };
  let finish, watch;
  const windows = {
    awaitTransientResult: () => new Promise((resolve) => { finish = resolve; }),
    observeTransients: (fn) => { watch = fn; seen.watching += 1; return () => { seen.watching -= 1; }; },
    openTransientSurface: async (request) => {
      seen.requests.push(request);
      setTimeout(() => { if (opened) watch("open", { requestId: request.requestId }); finish(end); }, 1);
      return { success: true, queued };
    },
  };
  return { seen, appServer: { getService: async (name) => (name === "DesktopWindowService" ? windows : null) } };
}

test("a question that waited behind another one until its time was up was not asked; one that came up was", async () => {
  await assert.rejects(showQuestion(ending({ reason: "timeout" }, { queued: true, opened: false }).appServer, question), notShown("behind another dialog"));
  const shown = ending({ reason: "timeout" }, { queued: true });
  assert.equal((await showQuestion(shown.appServer, question)).reason, "timeout");
  assert.equal(shown.seen.watching, 0, "stops watching");
});

const PROMPTS = {
  device: [createDeviceConsentPrompter, { deviceName: "Phone", ownerEmail: "a@example.test", platform: "android", keyStrength: "strongbox" }, ["allow"]],
  camera: [createRemoteCameraPrompter, { sessionId: "s-123456789" }, ["allow"]],
  site: [createSitePermissionPrompter, { appId: "org.example.App", appName: "App", origin: "https://a.example.test", kind: "camera" }, ["once", "always"]],
  app: [createPermissionPrompter, { appId: "org.example.App", appName: "App", label: "use the network" }, ["once", "always"]],
};
/** The device question answers with its switches too. */
const answerOf = (said) => said?.answer ?? said;
const NOT_AN_ALLOW = [
  ...["deny", "allow", "once", "always", "Allow", "ALLOW", " allow", "allow ", "yes", "confirm", "true", "", "constructor", null, undefined, true, 1, {}, ["allow"], ["once"]].map((action) => ({ reason: "action", action })),
  ...["escape", "timeout", "outside", "focus-loss", "replaced", "closed", "session-locked", "Action", "", null, undefined].flatMap((reason) => [{ reason }, { reason, action: "allow" }, { reason, action: "always" }]),
  {}, null, undefined, "allow", { action: "allow" }, { reason: "action", payload: { action: "allow" } },
];

for (const [kind, [create, request, allows]] of Object.entries(PROMPTS)) {
  test(`${kind}: only its own allow answers, chosen by the person, let anything in`, async () => {
    for (const end of NOT_AN_ALLOW) {
      if (end?.reason === "action" && allows.includes(end.action)) continue;
      assert.equal(answerOf(await create(ending(end).appServer)(request)), "deny", JSON.stringify(end));
    }
    for (const action of allows) assert.equal(answerOf(await create(ending({ reason: "action", action }).appServer)(request)), action);
    for (const reason of ["not-shown", "host-unavailable"]) await assert.rejects(create(ending({ reason, action: allows[0] }).appServer)(request), notShown(reason));
    await assert.rejects(create({ getService: async () => null })(request), notShown());
    const asked = ending({ reason: "escape" });
    await create(asked.appServer)(request);
    const { component, lane, mustShow, props } = asked.seen.requests[0];
    assert.deepEqual([component, lane, mustShow, props.type, props.humanOnly], ["dialog", "modal", true, "choice", true]);
    assert.deepEqual(props.actions.map((a) => a.id), ["deny", ...allows]);
    assert.ok(props.title && props.message);
  });
}

test("what asked refuses every answer but allow, whatever the question returned", async () => {
  const answers = ["deny", "not-asked", "not-shown", "once", "always", "Allow", "yes", "", null, undefined, true, 1, {}, ["allow"]];
  const failed = () => { throw new Error("no overlay"); };
  const jwk = { kty: "EC", crv: "P-256", x: "x", y: "y" };
  for (const ask of [...answers.map((answer) => async () => answer), failed, async () => failed()]) {
    const trust = new DeviceTrust({ ask, now: () => 1 });
    const saved = [];
    trust.read = async () => ({ policy: "ask", devices: {} });
    trust.update = async (change) => { saved.push(change); };
    await assert.rejects(trust.trust({ deviceId: "dev_1", deviceKeyJkt: "k" }, jwk, "assistant"), (e) => ["DEVICE_NOT_ALLOWED", "DEVICE_QUESTION_NOT_SHOWN"].includes(e.code));
    assert.equal(saved.length, 0, "nothing is recorded as trusted");

    const camera = new RemoteCameraConsent({ socketPath: "/nonexistent", ask, onChange: () => assert.fail("no camera goes live") });
    const lines = [];
    await camera.answer({ destroyed: false, write: (line) => lines.push(JSON.parse(line)), end() {}, on() {}, once() {} }, { t: "camera-request" });
    assert.deepEqual(lines.map((l) => l.t), ["deny"]);
    assert.ok(["CAMERA_NOT_ALLOWED", "CAMERA_QUESTION_NOT_SHOWN"].includes(lines[0].code));
  }
  const store = { lookup: async () => null, remember: async () => assert.fail("nothing is remembered") };
  for (const answer of answers.filter((a) => !["once", "always"].includes(a)).concat("allow")) {
    const { decision } = await decideSitePermission({ store, prompt: async () => answer, appId: "org.example.App", origin: "https://a.example.test", kind: "camera" });
    assert.equal(decision, "deny", JSON.stringify(answer));
  }
});
