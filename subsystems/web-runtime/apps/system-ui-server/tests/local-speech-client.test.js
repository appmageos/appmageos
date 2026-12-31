import { expect, test } from "bun:test";
import { DEFAULT_AI_SETTINGS } from "../src/server/ai/UserAiSettingsStore.js";
import { FREE_MEMORY_MB, localVoiceState, openLocalSpeech, quietForSpeechCheck, scheduleSpeechCheck } from "../src/server/ai/LocalSpeech.js";
import { openRecognizer, streamPhonon, warmPhonon } from "../src/server/ai/SpeechTransport.js";
import { CustomRealtimeVoiceEngine } from "../src/server/core/voice/engines/CustomRealtimeVoiceEngine.js";
import VoiceSelectorRpc from "../src/server/rpc/VoiceSelectorRpc.js";
import { ENGLISH_VOICES } from "../src/server/ai/SpeechModels.js";

function fixture({ language = "en_US", media = "installed", signedIn = true, ramAvailableMb = FREE_MEMORY_MB, free = FREE_MEMORY_MB * 1024 ** 2, ready = true } = {}) {
  const starts = [];
  const orchestration = {
    hardwareProfiler: { refresh: async () => ({ ramAvailableMb }) },
    ensureRunner: async id => { starts.push(id); return { socket: "/tmp/" + id }; },
    unloadRunner: async () => {},
  };
  const app = { getService: async name => name === "SystemMetricsService"
    ? { sampleNow: async () => ({ timestamp: Date.now(), summary: { memory: { availableBytes: free } } }) }
    : ({ status: async () => ({ signedIn }) }) };
  const agent = { identity: { requireCurrentUser: () => ({}) }, osConfig: { getSettings: async () => ({ language }) } };
  const open = options => openLocalSpeech(orchestration, app, agent, {
    media: async () => media, read: async () => ({ ready }), ...options,
  });
  return { starts, open, orchestration, agent, app };
}

test("default off keeps the original recognizer, frame identity and timing", async () => {
  expect(DEFAULT_AI_SETTINGS.localSpeechEnabled).toBe(false);
  const frames = [];
  const inference = {
    get localOrchestrator() { throw new Error("unexpected preflight"); },
    manager: { startLiveTranscription: async (model, options) => {
      expect(model).toBe("nova-2");
      expect(options.provider).toBe("deepgram");
      expect(options).not.toHaveProperty("localSpeech");
      return { sendAudio: frame => frames.push(frame), close() {} };
    } },
  };
  const engine = new CustomRealtimeVoiceEngine({ getService: async () => inference }, {
    mode: "local", agentConfig: { sttProvider: "deepgram", localSpeechEnabled: false },
  });
  await engine.start();
  const audio = Buffer.from([1, 2, 3, 4]);
  engine.writeAudioFrame(audio);
  expect(frames[0]).toBe(audio);
  expect(engine._recentPcm).toBeUndefined();
  await engine.stop();
});

test("ineligible calls never start a runner, failed and stalled checks return to normal routing", async () => {
  for (const settings of [{ media: "live" }, { media: "installer" }, { signedIn: false }, { language: "ta_IN" }, { free: FREE_MEMORY_MB * 1024 ** 2 - 1 }, { ramAvailableMb: FREE_MEMORY_MB - 1 }, { ramAvailableMb: null }]) {
    const f = fixture(settings);
    expect(await f.open()).toBeNull();
    expect(f.starts).toEqual([]);
  }
  expect(await fixture({ ready: false }).open()).toBeNull();
  expect(await fixture().open({ read: () => new Promise(() => {}), timeout: 10 })).toBeNull();
});

test("both runners warm up at open, one restart per call and one following online call", async () => {
  const f = fixture();
  const route = await f.open();
  expect(f.starts).toEqual(["stt-moonshine-streaming-small", "tts-phonon-31m-en"]);
  expect(await route.restart("stt")).toBe(true);
  expect(await route.restart("tts")).toBe(false);
  expect(route.sttProvider).toBe("local-ai-engine");
  expect(await f.open()).toBeNull();
  expect(f.starts.length).toBe(3);
  expect(await f.open()).toBeTruthy();
});

test("local recognition replays only 300 ms when opening and reconnecting, never switches within the call", async () => {
  const f = fixture();
  const engine = new CustomRealtimeVoiceEngine({}, {});
  engine.localSpeech = await f.open();
  engine.sttProvider = engine.localSpeech.sttProvider;
  const frames = [];
  engine.aiInfManager = { startLiveTranscription: async (_, options) => {
    expect(options.provider).toBe("local-ai-engine");
    return { sendAudio: frame => frames.push(frame), close() {} };
  } };
  engine.writeAudioFrame(Buffer.alloc(2400, 1));
  engine.writeAudioFrame(Buffer.alloc(9600, 2));
  await engine._connectSTT();
  expect(frames[0]).toEqual(Buffer.alloc(9600, 2));
  engine.writeAudioFrame(Buffer.alloc(800, 3));
  engine.sttConnection = null;
  await engine._reconnectSTT();
  expect(frames[2]).toEqual(Buffer.concat([Buffer.alloc(8800, 2), Buffer.alloc(800, 3)]));
  let ended = false;
  engine._endWithSentence = async () => { ended = true; };
  await engine._reconnectSTT();
  expect(ended).toBe(true);
  expect(await f.open()).toBeNull();
  await engine.stop();
  expect(engine._recentPcm).toBeNull();
});

test("recognizer sends keyterms before PCM and forwards starts, partials, finals and endpoints", async () => {
  const events = [], sent = [];
  let ws;
  class Socket {
    constructor() { ws = this; queueMicrotask(() => this.onopen()); }
    send(data) { sent.push(data); }
    close() {}
  }
  const conn = await openRecognizer({ socket: "/tmp/private.sock" }, { keyterms: ["AppMage"], callbacks: {
    onSpeechStarted: () => events.push("start"),
    onTranscript: data => events.push(data.speechFinal),
    onUtteranceEnd: () => events.push("end"),
  } }, Socket);
  const frame = Buffer.alloc(800);
  conn.sendAudio(frame);
  conn.finalize();
  expect(sent).toEqual([JSON.stringify({ keyterms: ["AppMage"] }), frame, "finalize"]);
  for (const event of [{ event: "speech_start" }, { event: "transcript", text: "a", isFinal: false },
    { event: "transcript", text: "abc", isFinal: true }, { event: "vad_stop" }]) ws.onmessage({ data: JSON.stringify(event) });
  expect(events).toEqual(["start", false, true, "end"]);
  conn.close();
});

test("synthesis failure retries once, keeps the text out of errors and marks the next call", async () => {
  const f = fixture();
  const localSpeech = await f.open();
  let attempts = 0;
  const stream = streamPhonon({ _ensureRunner: async () => { attempts++; throw new Error("sensitive"); } }, ["sensitive"], { localSpeech });
  await expect(stream.next()).rejects.toThrow("Local speech unavailable");
  expect(attempts).toBe(2);
  expect(await f.open()).toBeNull();
});

test("muting discards recent speech before a replacement socket opens", async () => {
  const engine = new CustomRealtimeVoiceEngine({}, {});
  engine.localSpeech = await fixture().open();
  engine.writeAudioFrame(Buffer.alloc(10000, 7));
  expect(engine._recentPcm.length).toBe(9600);
  engine.clearCaptureHistory();
  engine.writeAudioFrame(Buffer.alloc(640, 8));
  expect(engine._recentPcm).toEqual(Buffer.alloc(640, 8));
});

test("the local route accepts an interruption and uses the normal conversation log", async () => {
  const messages = [];
  let callbacks;
  const engine = new CustomRealtimeVoiceEngine({}, { mode: "local", localBargeInGate: true });
  engine.localSpeech = await fixture().open();
  engine.aiInfManager = { startLiveTranscription: async (_, options) => {
    callbacks = options.callbacks;
    return { close() {} };
  } };
  Object.defineProperty(engine, "log", { value: { info: (...args) => messages.push(args), warn: () => {}, error: () => {} } });
  engine.runInRequestContext = fn => fn();
  await engine._connectSTT();
  engine.botSpeaking = true;
  engine._turnToken = 42;
  let stopped = false;
  engine.stopSpeaking = () => { stopped = true; };
  callbacks.onTranscript({ text: "unique private utterance", isFinal: false, speechFinal: false });
  expect(stopped).toBe(true);
  callbacks.onTranscript({ text: "unique private utterance", isFinal: false, speechFinal: false });
  engine._turnGate = () => false;
  engine.pendingUserText = "unique private utterance";
  engine._flushUserTurn();
  expect(messages.some(([line]) => line.includes("USER TRANSCRIPT"))).toBe(true);
  await engine.stop();
});

test("wake and button use the same stored opt-in, never a request flag", async () => {
  const { default: Rpc } = await import("../src/server/rpc/RealtimeAiRpc.js.transpiled.mjs");
  for (const source of ["wake", "button"]) {
    for (const enabled of [undefined, false, "true", true]) {
      let received;
      const appServer = { getService: async name => name === "AIAgentService"
        ? { settingsStore: { read: async () => ({ localSpeechEnabled: enabled }) } }
        : { start: async (_, config) => { received = config; } } };
      await Rpc.prototype.startVoiceSession.call({ appServer, socket: {} }, { source, localSpeechEnabled: true });
      expect(received.localSpeechEnabled).toBe(enabled === true ? true : undefined);
    }
  }
});

test("a missing verdict starts nothing, and a slow cold start finishes only for the next call", async () => {
  const f = fixture();
  expect(await f.open({ read: async () => ({}) })).toBeNull();
  expect(f.starts).toHaveLength(0);
  let finish;
  const wait = new Promise(resolve => { finish = resolve; });
  const started = [];
  const ensure = f.orchestration.ensureRunner;
  f.orchestration.ensureRunner = async id => { started.push(id); await wait; return ensure(id); };
  const first = await f.open({ timeout: 25 });
  expect(first).toBeNull();
  expect(started.length).toBe(2);
  finish();
  await Bun.sleep(5);
  expect(f.starts.length).toBe(2);
  expect((await f.open()).ttsVoice).toBe("zoey");
});

test("only a quiet machine on mains or above 30 percent may benchmark", () => {
  const power = percentage => ({ battery: { percentage } });
  const idle = { cpuUsage: 8 };
  expect(quietForSpeechCheck(power(30), idle)).toBe(false);
  expect(quietForSpeechCheck(power(31), idle)).toBe(true);
  expect(quietForSpeechCheck({ externalPower: { online: true } }, idle)).toBe(true);
  expect(quietForSpeechCheck(power(90), { cpuUsage: 73 })).toBe(false);
  expect(quietForSpeechCheck(power(90), { ...idle, pressure: { memory: { avg10: 3 } } })).toBe(false);
});

test("opening keeps the first frame through a cold decision and sends it exactly once", async () => {
  const engine = new CustomRealtimeVoiceEngine({}, {});
  const frames = [];
  engine.aiInfManager = { startLiveTranscription: async () => ({ sendAudio: b => frames.push(b), close() {} }) };
  engine._openingLocal = true;
  engine.localSpeech = await fixture().open({ capture: () => {
    engine.writeAudioFrame(Buffer.alloc(800, 1));
    for (let n = 0; n < 40; n++) engine.writeAudioFrame(Buffer.alloc(800, 2));
  } });
  engine._openingLocal = false;
  await engine._connectSTT();
  expect(frames.length).toBe(41);
  expect(frames[0][0]).toBe(1);
  expect(engine._recentPcm).toEqual(Buffer.alloc(9600, 2));
  await engine.stop();
});

test("only bundled names select a voice and all 25 preview on the same provider", async () => {
  expect(DEFAULT_AI_SETTINGS.localSpeechVoice).toBe("zoey");
  expect((await fixture().open({ voice: "unknown" })).ttsVoice).toBe("zoey");
  expect((await fixture().open({ voice: "hugh" })).ttsVoice).toBe("hugh");
  const requests = [];
  const localOrchestrator = { registry: { getState: () => ({ state: "downloaded" }) } };
  const manager = { synthesizeSpeech: async (...args) => { requests.push(args); return { audioBase64: "AA==", mimeType: "audio/wav" }; } };
  const rpc = new VoiceSelectorRpc(null, { getService: async () => ({ localOrchestrator, manager }) });
  const modelId = "phonon-31m-en";
  const list = await rpc.getVoices({ filters: { modelId, provider: "local-ai-engine" } });
  expect(list.length).toBe(25);
  const files = Object.keys(ENGLISH_VOICES);
  for (const voice of list) {
    expect(files).toContain(voice.id + ".safetensors");
    expect(["american", "british"]).toContain(voice.accent);
    expect(["female", "male"]).toContain(voice.gender);
    await rpc.getVoiceSample({ voiceId: voice.value });
    expect(requests.at(-1)).toEqual(["local-ai-engine", modelId, expect.objectContaining({ voice: voice.id })]);
  }
});

test("background self-check uses synthetic requests once and saves just the keyed verdict", async () => {
  const { starts, orchestration, agent, app } = fixture();
  const get = app.getService;
  app.getService = async name => {
    if (name === "SystemMetricsService") return {
      getPowerState: () => ({ battery: { percentage: 80 } }),
      sampleNow: async () => ({ timestamp: Date.now(), summary: { cpuUsage: 5, memory: { availableBytes: 4 * 1024 ** 3 } } }),
    };
    if (name === "RealtimeVoiceService") return { session: null };
    return get(name);
  };
  let enabled = false;
  Object.assign(agent, { localOrchestrator: orchestration, appServer: app, settingsStore: { read: async () => ({ localSpeechEnabled: enabled }) } });
  let saved = { key: "v1" };
  const probes = [];
  const schedule = async () => {
    scheduleSpeechCheck(agent, 0, {
      media: async () => "installed", read: async () => saved,
      fetch: async (socket, path, options) => {
        probes.push([path, options.body]);
        return Response.json({ version: 1, kind: socket.includes("stt-") ? "stt" : "tts", keepsUp: true });
      },
      write: async (_, value) => { saved = value; },
    });
    await Bun.sleep(20);
  };
  await schedule();
  expect(starts).toHaveLength(0);
  enabled = true;
  await schedule();
  await schedule();
  expect(starts).toHaveLength(2);
  expect(probes).toEqual([["/v1/self-check", "{}"], ["/v1/self-check", "{}"]]);
  expect(saved).toEqual({ key: "v1", ready: true });
});

test("warm decision drops a stalled check at 300 ms and never launches a runner afterward", async () => {
  const f = fixture();
  f.orchestration.getRunnerStates = () => ({
    "stt-moonshine-streaming-small": { state: "ready" }, "tts-phonon-31m-en": { state: "ready" },
  });
  const start = performance.now();
  expect(await f.open({ read: async () => { await Bun.sleep(550); return { ready: true }; } })).toBeNull();
  expect(performance.now() - start).toBeLessThan(500);
  await Bun.sleep(300);
  expect(f.starts).toHaveLength(0);
});

test("the state shown in Settings says what the next conversation does, and starts nothing", async () => {
  const f = fixture();
  const events = [];
  Object.assign(f.agent, { localOrchestrator: f.orchestration, settingsStore: { read: async () => ({ localSpeechEnabled: true }) },
    appServer: { getService: f.app.getService, io: { emit: name => events.push(name) } } });
  let ready = true;
  const state = async (media = "installed") => (await localVoiceState(f.agent, { media: async () => media, read: async () => ({ key: "v1", ready }) })).state;
  expect(await state()).toBe("unavailable");
  f.orchestration.registry = { getState: () => ({ state: "downloaded" }) };
  expect(await state("live")).toBe("unavailable");
  expect(await state()).toBe("ready");
  const call = await f.open();
  call.failed();
  expect(await state()).toBe("stopped");
  expect(await f.open()).toBeNull();
  expect(await state()).toBe("ready");
  expect(events).toHaveLength(2);
  ready = undefined;
  expect(await state()).toBe("waiting");
  ready = false;
  expect(await state()).toBe("slow");
  f.agent.osConfig.getSettings = async () => ({ language: "hi_IN" });
  ready = undefined;
  expect(await state()).toBe("language");
  expect(f.starts).toHaveLength(2);
});

test("a check that had to wait for sign-in, English or memory is planned again; a live session is not", async () => {
  for (const [options, again] of [[{ signedIn: false }, true], [{ language: "hi_IN" }, true], [{ free: 1 }, true], [{ media: "live" }, false]]) {
    const f = fixture(options);
    const get = f.app.getService;
    f.app.getService = async name => name === "SystemMetricsService" ? { ...(await get(name)), getPowerState: () => null } : get(name);
    Object.assign(f.agent, { localOrchestrator: f.orchestration, appServer: f.app, settingsStore: { read: async () => ({ localSpeechEnabled: true }) } });
    scheduleSpeechCheck(f.agent, 0, { media: async () => options.media ?? "installed", read: async () => ({ key: "v1" }) });
    await Bun.sleep(20);
    expect(Boolean(f.orchestration.speechCheckTimer)).toBe(again);
    clearTimeout(f.orchestration.speechCheckTimer);
    expect(f.starts).toHaveLength(0);
  }
});

test("silent warm-up uses only the local socket and yields to speech", async () => {
  const engine = new CustomRealtimeVoiceEngine({}, {});
  engine.localSpeech = {};
  engine._warmup = new AbortController();
  let observed;
  const pending = warmPhonon("zoey", engine._warmup.signal, (socket, path, options) => {
    observed = { socket, path, options };
    return new Promise((_, reject) => options.signal.addEventListener("abort", () => reject(new Error("cancelled"))));
  });
  expect(observed.socket.endsWith("/appmage-speech-tts.sock")).toBe(true);
  expect(observed.path).toBe("/v1/audio/speech");
  expect(JSON.parse(observed.options.body)).toEqual({ text: "Ready to help.", voice: "zoey", warmup: true });
  engine.writeAudioFrame(Buffer.alloc(800), 0.04);
  expect(observed.options.signal.aborted).toBe(true);
  await pending;
  expect(engine._warmup).toBeNull();
});

test("a real reply cancels local warm-up before queuing text", () => {
  const engine = new CustomRealtimeVoiceEngine({}, {});
  engine.localSpeech = {};
  engine._warmup = new AbortController();
  const { signal } = engine._warmup;
  let stopped = false;
  engine._speakNow({ spokenChars: 0, segment: { queue: { push() { stopped = signal.aborted; } } } }, "Hello.");
  expect(stopped).toBe(true);
});
