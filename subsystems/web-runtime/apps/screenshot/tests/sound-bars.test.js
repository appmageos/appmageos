// docs/usage.md: a person sees whether the microphone and the desktop are heard, before and during a recording.
import test from "node:test";
import assert from "node:assert/strict";
import { MiniDocument, MiniElement } from "../../installer/tests/helpers/mini-dom.js";
import { RecordingSession } from "../src/client/components/RecordingSession.js";
import { RecordingIndicatorApplet } from "../src/client/components/RecordingIndicatorApplet.js";
import { barPercent, cleanSound, microphoneIsSilent, microphoneIsUnknown } from "../src/client/SoundLevel.js";
import { createScreenshotTool } from "./helpers/screenshot-component-fixture.js";

MiniElement.prototype.appendChild ??= function appendChild(child) { this.append(child); return child; };
const ID = "6f1c2d9e-8a4b-4c1e-9b7a-0d3e5f6a7b8c";
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const mic = (peakDb, silentSeconds = 0) => ({ source: "mic", peakDb, silentSeconds });

function page(t) {
  const had = Object.getOwnPropertyDescriptor(globalThis, "document"), doc = new MiniDocument();
  globalThis.document = doc;
  t.after(() => { if (had) Object.defineProperty(globalThis, "document", had); else delete globalThis.document; });
  return doc;
}

test("a bar goes from -60 dB to 0; only a microphone that stays silent is told; foreign values are left out", () => {
  assert.deepEqual([null, -90, -60, -30, 0, 3].map(barPercent), [0, 0, 0, 50, 100, 100]);
  assert.equal(microphoneIsSilent([mic(null, 5)]), true);
  assert.equal(microphoneIsSilent([mic(null, 4)]), false);
  const lost = cleanSound([{ ...mic(null, 9), failed: true }]);
  assert.deepEqual([microphoneIsSilent(lost), microphoneIsUnknown(lost), microphoneIsUnknown([mic(null, 9)])], [false, true, false], "a meter that ended says nothing about the microphone");
  assert.equal(microphoneIsSilent([{ source: "desktop", peakDb: null, silentSeconds: 900 }]), false);
  assert.deepEqual(cleanSound([{ source: "mic", peakDb: "x", silentSeconds: null, name: "secret" }, { source: "constructor" }]), [mic(null)]);
  assert.deepEqual(cleanSound(undefined), []);
});

test("while recording, the panel shows how loud it is and says when the microphone is silent; the state answers too", async t => {
  const doc = page(t), asked = [];
  let sound = [mic(-30)];
  const session = new RecordingSession({});
  session.rpc = async method => { asked.push(method); return { state: "recording", recordingId: ID, sound }; };
  const contract = session.initializeCapabilities();
  const applet = new RecordingIndicatorApplet({ panel: { recordingSession: session } });
  applet.applyStyles = () => {};
  applet.el = (tag, className) => { const made = doc.createElement(tag); made.className = className; return made; };
  doc.body.append(await applet.render());
  t.after(() => { applet.destroy(); contract.destroy(); session.destroy(); });
  const bar = source => applet.element.querySelector(`[data-sound="${source}"]`), told = () => applet.element.querySelector(".ri-silent");
  assert.equal(bar("mic").hidden, true);
  session.onStarted({ recordingId: ID, startedAt: 1 });
  await wait(320);
  assert.equal(bar("mic").hidden, false);
  assert.equal(bar("mic").querySelector(".sound-fill").style.inlineSize, "50%");
  assert.equal(bar("desktop").hidden, true);
  assert.equal(told().hidden, true);
  sound = [mic(null, 6)];
  await wait(300);
  assert.equal(told().hidden, false);
  assert.equal(told().textContent, "No sound from the microphone");
  assert.deepEqual(contract.read("screenshot.recording.state").value.sound, [mic(null, 6)]);
  session.onPaused({ recordingId: ID, elapsedMs: 5 });
  assert.deepEqual([bar("mic").hidden, told().hidden, session.sound], [true, true, []]);
  const before = asked.length;
  await wait(600);
  assert.equal(asked.length, before, "a paused recording isn't asked");
});

test("a recording without sound is asked once", async t => {
  let asked = 0;
  const session = new RecordingSession({});
  session.rpc = async () => { asked += 1; return { state: "recording", recordingId: ID, sound: [] }; };
  t.after(() => session.destroy());
  session.onStarted({ recordingId: ID, startedAt: 1 });
  await wait(900);
  assert.equal(asked, 1);
});

test("a click on a bar doesn't stop the recording", async t => {
  const doc = page(t), session = new RecordingSession({}), calls = [];
  session.rpc = async method => { calls.push(method); return { success: true }; };
  const applet = new RecordingIndicatorApplet({ panel: { recordingSession: session } });
  applet.applyStyles = () => {};
  applet.el = (tag, className) => { const made = doc.createElement(tag); made.className = className; return made; };
  doc.body.append(await applet.render());
  t.after(() => { applet.destroy(); session.destroy(); });
  session.onStarted({ recordingId: ID, startedAt: 1 });
  session.stopRecording = async () => { calls.push("stop"); };
  applet._onPointerDown({ target: applet.element.querySelector('[data-sound="mic"]'), stopPropagation() {}, preventDefault() {} });
  assert.deepEqual(calls, []);
  applet._onPointerDown({ target: applet.element.querySelector(".ri-stop-time"), stopPropagation() {}, preventDefault() {} });
  assert.deepEqual(calls, ["stop"]);
});

test("the options open the microphone only while its bar is on the screen", async t => {
  const doc = page(t), tool = createScreenshotTool({}), asked = [];
  tool.rpc = async (method, input) => { if (method === "SystemRpc.measureSound") asked.push(input.sources.join()); return { sound: input.sources.map(source => ({ source, peakDb: -30, silentSeconds: 0 })) }; };
  const root = doc.createElement("div");
  root.innerHTML = '<div class="options-popover" hidden><span data-sound="mic" hidden><span class="sound-fill"></span></span><span data-sound="desktop" hidden><span class="sound-fill"></span></span><p class="opt-silent" hidden></p></div>';
  doc.body.append(root);
  Object.assign(tool, { root, menuWrapper: null });
  tool.model.active = true;
  const popover = root.querySelector(".options-popover"), bar = root.querySelector('[data-sound="mic"]');
  t.after(() => { popover.hidden = true; });
  const quiet = async why => { tool.followSound(); await wait(30); assert.deepEqual(asked, [], why); };
  tool.options.mic = true;
  tool.model.mediaType = "screencast";
  await quiet("closed options");
  popover.hidden = false;
  tool.model.mediaType = "screenshot";
  await quiet("a photo has no sound");
  tool.model.mediaType = "screencast";
  tool.options.mic = false;
  await quiet("the switch is off");
  tool.options.mic = true;
  tool.followSound(); tool.followSound();
  await wait(400);
  assert.ok(asked.length >= 2 && asked.length <= 4 && asked.every(sources => sources === "mic"), `one follower: ${asked}`);
  assert.equal(bar.hidden, false);
  assert.equal(bar.querySelector(".sound-fill").style.inlineSize, "50%");
  tool.model.active = false; // Esc, a click outside, or the shutter
  await wait(250);
  assert.equal(asked.at(-1), "", "closed at once, not when the lease ends");
  assert.equal(bar.hidden, true);
  const before = asked.length;
  await wait(250);
  assert.equal(asked.length, before);
});
