// 2026-12-04: natural voice. The mic stays open while the Assistant speaks (full
// duplex); its own words coming back are dropped, "mm-hmm" does not interrupt, real words do;
// each step is named for the card, and a slow first step gets a short spoken line.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CustomRealtimeVoiceEngine, isEchoOf, isBackchannel } from "../src/server/core/voice/engines/CustomRealtimeVoiceEngine.js";
import { stepLabel } from "../src/server/core/voice/stepLabels.js";

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

test("its own words are echo; the user's words are not", () => {
  const said = "It's 5:42 in the evening. Anything else?";
  assert.equal(isEchoOf("in the evening", said), true);
  assert.equal(isEchoOf("anything else", said), true);
  assert.equal(isEchoOf("what's the date", said), false);
  assert.equal(isEchoOf("and what's the weather in the evening", said), false);
  assert.equal(isEchoOf("evening", ""), false);
});

test("back-channels are listening, not interrupting", () => {
  for (const s of ["mm-hmm", "Yeah.", "okay", "I see", "uh huh"]) assert.equal(isBackchannel(s), true, s);
  for (const s of ["stop", "what's the date", "okay what about tomorrow"]) assert.equal(isBackchannel(s), false, s);
});

test("step labels name the work; instant steps say nothing", () => {
  assert.deepEqual(stepLabel({ toolName: "web_search" }), { label: "Searching the web", preamble: "Let me look that up." });
  assert.equal(stepLabel({ toolName: "os_rpc_call", args: { method: "CalendarRpc.listEvents" } }).label, "Checking your calendar");
  assert.equal(stepLabel({ toolName: "spawn_agent" }).preamble, null);
  assert.equal(stepLabel({ toolName: "end_voice" }), null);
  assert.equal(stepLabel({ toolName: "something_new" }).label, "Working on it");
});

function rig() {
  const engine = new CustomRealtimeVoiceEngine({}, {});
  engine.threadId = "avatar-live";
  engine.log = { info() {}, warn() {}, error() {}, debug() {} };
  const audio = [], steps = [], events = [];
  engine.on("audio_chunk", (pcm) => audio.push(Buffer.from(pcm).toString()));
  engine.on("step", (s) => steps.push(s.label));
  for (const e of ["turn_start", "turn_end"]) engine.on(e, () => events.push(e));
  engine.aiInfManager = { async *streamSpeech(model, queue) { for await (const text of queue) yield Buffer.from(text); } };
  const agent = { turn: null };
  engine.agentService = {
    converse: (threadId, text, options) => new Promise((resolve, reject) => {
      agent.turn = { options, resolve };
      options.controller.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
    }),
    steerVoice: () => true,
    takeVoiceEndRequest: () => null,
  };
  return { engine, audio, steps, events, agent };
}

test("a slow first step gets a short spoken line and a card label; the turn reports start and end", async () => {
  const { engine, audio, steps, events, agent } = rig();
  const done = engine._processTurn("who won the match");
  await tick();
  agent.turn.options.onToolActivity({ phase: "started", toolName: "web_search", args: { query: "match" } });
  agent.turn.options.onToolActivity({ phase: "started", toolName: "web_fetch", args: {} });
  await tick();
  assert.deepEqual(audio, ["Let me look that up. "], "one line, only before the first step");
  assert.deepEqual(steps, ["Searching the web", "Reading a web page"]);
  agent.turn.options.onTextDelta("They won 2 to 1.");
  agent.turn.resolve({ type: "message" });
  await done;
  assert.deepEqual(events, ["turn_start", "turn_end"]);
  assert.equal(steps.at(-1), null, "the label clears when the turn ends");
});

test("no spoken line when the model already said something before the step", async () => {
  const { engine, audio, agent } = rig();
  const done = engine._processTurn("check the news");
  await tick();
  agent.turn.options.onTextDelta("Sure, checking. ");
  await tick();
  agent.turn.options.onToolActivity({ phase: "started", toolName: "web_search" });
  await tick();
  assert.deepEqual(audio, ["Sure, checking. "]);
  agent.turn.resolve({ type: "message" });
  await done;
});

test("while its voice may be in the mic: echo and back-channels are dropped, real words barge in", async () => {
  const { engine } = rig();
  let callbacks = null;
  engine.aiInfManager.startLiveTranscription = async (model, opts) => { callbacks = opts.callbacks; return { send() {}, close() {}, on() {} }; };
  await engine._openSTT();
  assert.ok(callbacks?.onTranscript, "the engine hands STT its callbacks");
  const heard = [];
  engine._handleTranscript = (d) => heard.push(d.text);
  let stopped = 0;
  engine.stopSpeaking = () => { stopped++; engine.botSpeaking = false; };
  engine._botTextLog = [{ text: "It's sunny and twenty degrees today.", at: Date.now() }];
  engine.botSpeaking = true;
  const say = (text) => callbacks.onTranscript({ text, isFinal: true });
  say("sunny and twenty degrees");
  say("mm-hmm");
  assert.deepEqual(heard, [], "echo and back-channel do not reach the turn");
  say("what about tomorrow");
  assert.deepEqual(heard, ["what about tomorrow"]);
  assert.equal(stopped, 1, "real words stop its speech");
  // Its voice also trips "speech started": that alone no longer cuts it off.
  engine.botSpeaking = true;
  let starts = 0; engine.on("user_speech_start", () => starts++);
  callbacks.onSpeechStart?.();
  assert.equal(starts, 0);
  assert.equal(engine.botSpeaking, true);
});

test("an utterance is the final pieces joined; a sentence that goes on waits for the rest", async () => {
  const { engine } = rig();
  const turns = [];
  engine._processTurn = (text) => { turns.push(text); };
  // Deepgram: two final pieces of one sentence, the end of speech only on the second.
  engine._handleTranscript({ text: "Can you change my desktop wallpaper", isFinal: true, speechFinal: false });
  engine._handleTranscript({ text: "to something with boats?", isFinal: true, speechFinal: true });
  assert.deepEqual(turns, ["Can you change my desktop wallpaper to something with boats?"]);
  // A pause after "Cool. Can you" is not the end: the rest joins it.
  engine._handleTranscript({ text: "Cool. Can you", isFinal: true, speechFinal: true });
  await tick(50);
  assert.equal(turns.length, 1, "held: the sentence plainly goes on");
  engine._handleTranscript({ text: "switch to light mode", isFinal: false });
  engine._handleTranscript({ text: "switch to light mode.", isFinal: true, speechFinal: true });
  assert.deepEqual(turns.at(-1), "Cool. Can you switch to light mode.");
});

test("a steer that cut the reply short tells the model what was heard first", async () => {
  const { AIAgentServiceClass, voiceCutNote } = await import("../src/server/services/AIAgentService.js").then((m) => ({ AIAgentServiceClass: m.default, voiceCutNote: m.voiceCutNote }));
  const steers = [];
  const svc = Object.create(AIAgentServiceClass.prototype);
  svc.toolLoop = { steer: (threadId, text, source = null) => { steers.push({ text, source }); return true; } };
  svc.appServer = { io: { emit() {} } };
  assert.equal(svc.steerVoice("avatar-live", "and tomorrow?", { heard: "It's sunny today" }), true);
  assert.deepEqual(steers, [{ text: voiceCutNote("It's sunny today"), source: "harness" }, { text: "and tomorrow?", source: null }]);
});

test("2026-12-05: a final piece followed only by a duplicate in-progress tail is still sent", async () => {
  const { engine } = rig();
  const turns = [];
  engine._processTurn = (text) => { turns.push(text); };
  engine._handleTranscript({ text: "No. Tell me about Berkshire Hathaway company and its founder.", isFinal: true, speechFinal: false });
  engine._handleTranscript({ text: "Founder.", isFinal: false, speechFinal: false });
  await tick(1700);
  assert.deepEqual(turns, ["No. Tell me about Berkshire Hathaway company and its founder."], "sent about 1.5 s after the last words, not 13 s later");
});

test("2026-12-05: Deepgram re-sending words already sent does not cut the new reply", async () => {
  const { engine } = rig();
  let callbacks = null;
  engine.aiInfManager.startLiveTranscription = async (model, opts) => { callbacks = opts.callbacks; return { send() {}, close() {}, on() {} }; };
  await engine._openSTT();
  const turns = [];
  engine._processTurn = (text) => { turns.push(text); };
  let stopped = 0;
  engine.stopSpeaking = () => { stopped++; };
  callbacks.onTranscript({ text: "Answer.", isFinal: true, speechFinal: true });
  assert.deepEqual(turns, ["Answer."]);
  engine.botSpeaking = true; // the reply has started
  callbacks.onTranscript({ text: "Answer.", isFinal: false, speechFinal: false });
  assert.equal(stopped, 0, "the repeat is not the user talking");
  callbacks.onTranscript({ text: "wait, one more thing", isFinal: false, speechFinal: false });
  assert.equal(stopped, 1, "new words still interrupt");
});

test("2026-12-05: words that start a new turn don't mute the new reply (it was never spoken)", async () => {
  const { engine, audio, agent } = rig();
  let callbacks = null;
  engine.aiInfManager.startLiveTranscription = async (model, opts) => { callbacks = opts.callbacks; return { send() {}, close() {}, on() {} }; };
  await engine._openSTT();
  // A reply is playing.
  const first = engine._processTurn("tell me about Berkshire Hathaway");
  await tick();
  agent.turn.options.onTextDelta("Berkshire Hathaway is a conglomerate. ");
  await tick();
  engine._noteBotAudio(48000); // its audio is still being heard
  const firstTurn = agent.turn;
  // As in the session: the model has finished, only its speech is still playing, so there is
  // no running step to steer and the words start a new turn.
  engine.agentService.steerVoice = () => false;
  // The user asks something new; the final words start a new turn.
  callbacks.onTranscript({ text: "How did Warren Buffett pass away?", isFinal: true, speechFinal: true });
  await tick();
  assert.notEqual(agent.turn, firstTurn, "a new turn started");
  agent.turn.options.onTextDelta("He hasn't passed away. ");
  await tick();
  assert.equal(audio.at(-1), "He hasn't passed away. ", "the new reply is spoken");
  agent.turn.resolve({ type: "message" });
  firstTurn.resolve({ type: "message" });
  await first;
});

test("2026-12-05: a reply that was never streamed (the step limit) is still spoken", async () => {
  const { engine, audio, agent } = rig();
  const done = engine._processTurn("play the video");
  await tick();
  agent.turn.resolve({ type: "message", message: { content: "Sorry, I couldn't get that done. Want me to try a different way?", iterationLimitReached: true } });
  await done;
  assert.ok(audio.some((t) => /couldn't get that done/.test(t)), `spoken: ${JSON.stringify(audio)}`);
});
