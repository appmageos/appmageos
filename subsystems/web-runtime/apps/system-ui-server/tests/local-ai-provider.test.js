import { test, expect, describe } from "bun:test";

import { LocalAIProvider } from "../src/server/ai/LocalAIProvider.js";

function makeFakeOrchestrator() {
  const ensureRunnerCalls = [];
  return {
    ensureRunnerCalls,
    async ensureRunner(runnerId, modelId) {
      ensureRunnerCalls.push({ runnerId, modelId });
      return { host: "127.0.0.1", port: 41234 };
    },
  };
}

function jsonResponse(body, { ok = true, status = 200 } = {}) {
  return { ok, status, json: async () => body };
}

function sseResponse(lines) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const line of lines) controller.enqueue(encoder.encode(line));
      controller.close();
    },
  });
  return { ok: true, body: stream };
}

/** Builds a LocalAIProvider through the exact same construction/initialization path
 * AIInferenceManager._getProvider() uses for every provider, local or cloud: `new
 * ProviderClass(appServer, manager)` then `instance.initialize({ model, providerSettings })` --
 * no LocalAIProvider-specific constructor args, matching local-ai-engine-architecture.md §9's
 * "local is one among all the providers" correction. */
async function makeProvider({ model = "qwen3-0.6b", orchestrator = makeFakeOrchestrator(), fetchImpl } = {}) {
  const provider = new LocalAIProvider(null, null);
  await provider.initialize({ model, modelSettings: {}, providerSettings: { orchestrator, catalogService: null, fetchImpl } });
  return { provider, orchestrator };
}

describe("LocalAIProvider construction matches AIInferenceManager's uniform provider contract", () => {
  test("model comes from apiConfig (set via initialize()), not a per-call options.model", async () => {
    const orchestrator = makeFakeOrchestrator();
    const { provider } = await makeProvider({ model: "qwen3-0.6b", orchestrator, fetchImpl: async () => jsonResponse({ choices: [{ message: { content: "hi" }, finish_reason: "stop" }] }) });

    await provider.chat([{ role: "user", content: "hello" }], {});

    expect(orchestrator.ensureRunnerCalls[0]).toEqual({ runnerId: "llm-qwen3-0.6b", modelId: "qwen3-0.6b" });
  });
});

describe("LocalAIProvider.chat", () => {
  test("ensures the LLM runner (runnerId 'llm-<model>') and returns canonical shape", async () => {
    const fetchCalls = [];
    const fetchImpl = async (url, opts) => {
      fetchCalls.push({ url, opts });
      return jsonResponse({ choices: [{ message: { content: "hi there" }, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } });
    };
    const { provider, orchestrator } = await makeProvider({ model: "qwen3-0.6b", fetchImpl });

    const result = await provider.chat([{ role: "user", content: "hello" }], {});

    expect(orchestrator.ensureRunnerCalls[0]).toEqual({ runnerId: "llm-qwen3-0.6b", modelId: "qwen3-0.6b" });
    expect(fetchCalls[0].url).toBe("http://127.0.0.1:41234/v1/chat/completions");
    expect(result.message.content).toBe("hi there");
    expect(result.usage.total_tokens).toBe(8);
  });

  test("throws with the runner's HTTP status when the response is not ok", async () => {
    const { provider } = await makeProvider({ fetchImpl: async () => jsonResponse({}, { ok: false, status: 503 }) });
    await expect(provider.chat([], {})).rejects.toThrow(/503/);
  });

  test("throws a clear error when no model was configured at initialize() time", async () => {
    const provider = new LocalAIProvider(null, null);
    await provider.initialize({ model: null, providerSettings: { orchestrator: makeFakeOrchestrator() } });
    await expect(provider.chat([], {})).rejects.toThrow(/no model configured/);
  });

  test("tool_calls in the response are preserved in canonical shape", async () => {
    const fetchImpl = async () => jsonResponse({
      choices: [{ message: { content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "run_shell_command", arguments: '{"cmd":"ls"}' } }] }, finish_reason: "tool_calls" }],
    });
    const { provider } = await makeProvider({ fetchImpl });
    const result = await provider.chat([], {});
    expect(result.message.content).toBeUndefined();
    expect(result.message.tool_calls[0].function.name).toBe("run_shell_command");
  });

  test("thinking is OFF by default (live-verified §-worthy finding: burns the token budget " +
    "otherwise) using the confirmed-working chat_template_kwargs shape, not the ineffective " +
    "top-level 'thinking' param", async () => {
    let capturedBody;
    const fetchImpl = async (url, opts) => {
      capturedBody = JSON.parse(opts.body);
      return jsonResponse({ choices: [{ message: { content: "hi" }, finish_reason: "stop" }] });
    };
    const { provider } = await makeProvider({ fetchImpl });
    await provider.chat([], {});
    expect(capturedBody.chat_template_kwargs).toEqual({ enable_thinking: false });
    expect(capturedBody.thinking).toBeUndefined();
  });

  test("options.thinking: true opts back into reasoning explicitly", async () => {
    let capturedBody;
    const fetchImpl = async (url, opts) => {
      capturedBody = JSON.parse(opts.body);
      return jsonResponse({ choices: [{ message: { content: "hi" }, finish_reason: "stop" }] });
    };
    const { provider } = await makeProvider({ fetchImpl });
    await provider.chat([], { thinking: true });
    expect(capturedBody.chat_template_kwargs).toEqual({ enable_thinking: true });
  });

  // Real bug caught live (2026-09-13), traced by replaying a stuck thread's exact stored history
  // directly against llama-server: with no repeat_penalty set, a tiny model (Qwen3-0.6B) whose
  // context already holds a few identical short replies (a realistic realtime-voice pattern)
  // falls into genuine in-context repetition lock-in -- it repeats that exact prior reply
  // verbatim for every subsequent turn, regardless of what the new user message says. Confirmed
  // by direct reproduction: identical history + a brand new question -> the stale reply with no
  // repeat_penalty; the identical request with repeat_penalty: 1.15 -> a real, on-topic answer.
  test("sends a repeat_penalty by default, the fix for real in-context repetition lock-in", async () => {
    let capturedBody;
    const fetchImpl = async (url, opts) => {
      capturedBody = JSON.parse(opts.body);
      return jsonResponse({ choices: [{ message: { content: "hi" }, finish_reason: "stop" }] });
    };
    const { provider } = await makeProvider({ fetchImpl });
    await provider.chat([], {});
    expect(capturedBody.repeat_penalty).toBe(1.15);
  });

  test("options.repeatPenalty overrides the default", async () => {
    let capturedBody;
    const fetchImpl = async (url, opts) => {
      capturedBody = JSON.parse(opts.body);
      return jsonResponse({ choices: [{ message: { content: "hi" }, finish_reason: "stop" }] });
    };
    const { provider } = await makeProvider({ fetchImpl });
    await provider.chat([], { repeatPenalty: 1.3 });
    expect(capturedBody.repeat_penalty).toBe(1.3);
  });
});

describe("LocalAIProvider.streamChat", () => {
  test("yields text_delta events parsed from SSE, then a done event", async () => {
    const sse = sseResponse([
      'data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"lo"}}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
      "data: [DONE]\n\n",
    ]);
    const { provider } = await makeProvider({ fetchImpl: async () => sse });

    const events = [];
    for await (const ev of provider.streamChat([], {})) events.push(ev);

    expect(events.filter((e) => e.type === "text_delta").map((e) => e.content)).toEqual(["Hel", "lo"]);
    expect(events.some((e) => e.type === "done" && e.reason === "stop")).toBe(true);
  });

  test("yields tool_call_start then tool_call_delta events, reconstructing fragmented arguments", async () => {
    const sse = sseResponse([
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"run_shell_command","arguments":""}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"cmd\\":"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"ls\\"}"}}]}}]}\n\n',
      "data: [DONE]\n\n",
    ]);
    const { provider } = await makeProvider({ fetchImpl: async () => sse });

    const events = [];
    for await (const ev of provider.streamChat([], {})) events.push(ev);

    expect(events[0]).toMatchObject({ type: "tool_call_start", toolName: "run_shell_command", callId: "call_1" });
    const deltas = events.filter((e) => e.type === "tool_call_delta");
    expect(deltas.map((d) => d.argumentChunk).join("")).toBe('{"cmd":"ls"}');
    expect(deltas.every((d) => d.callId === "call_1")).toBe(true);
  });

  test("a connection failure yields a single error event instead of throwing", async () => {
    const { provider } = await makeProvider({ fetchImpl: async () => { throw new Error("connection refused"); } });
    const events = [];
    for await (const ev of provider.streamChat([], {})) events.push(ev);
    expect(events).toEqual([{ type: "error", error: "connection refused" }]);
  });
});

describe("LocalAIProvider.createEmbeddings", () => {
  test("ensures the embed runner and returns embeddings array", async () => {
    const fetchImpl = async () => jsonResponse({ data: [{ embedding: [0.1, 0.2] }], usage: { total_tokens: 4 } });
    const { provider, orchestrator } = await makeProvider({ model: "all-minilm-l6-v2", fetchImpl });

    const result = await provider.createEmbeddings({ texts: ["hello world"] });

    expect(orchestrator.ensureRunnerCalls[0].runnerId).toBe("embed-all-minilm-l6-v2");
    expect(result.embeddings).toEqual([[0.1, 0.2]]);
  });

  test("an input longer than the model's window is shortened and sent again (llama-server 500)", async () => {
    const sent = [];
    const fetchImpl = async (url, init) => {
      const { input } = JSON.parse(init.body);
      sent.push(input.map((t) => t.length));
      const tokens = Math.ceil(Math.max(...input.map((t) => t.length)) / 5);
      if (tokens > 512) return { ok: false, status: 500, text: async () => `{"error":{"code":500,"message":"input (${tokens} tokens) is too large to process. increase the physical batch size (current batch size: 512)"}}` };
      return jsonResponse({ data: input.map(() => ({ embedding: [1] })) });
    };
    const { provider } = await makeProvider({ model: "all-minilm-l6-v2", fetchImpl });
    const result = await provider.createEmbeddings({ texts: ["short", "x".repeat(3000)] });
    expect(result.embeddings).toHaveLength(2);
    expect(sent).toHaveLength(2);
    expect(sent[1][0]).toBe(5); // short inputs untouched
    expect(sent[1][1]).toBeLessThanOrEqual(2560);
  });

  test("other runner errors still fail, with the runner's message", async () => {
    const fetchImpl = async () => ({ ok: false, status: 503, text: async () => "loading model" });
    const { provider } = await makeProvider({ model: "all-minilm-l6-v2", fetchImpl });
    await expect(provider.createEmbeddings({ texts: ["a"] })).rejects.toThrow(/503: loading model/);
  });

  test("throws when texts[] is missing or empty", async () => {
    const { provider } = await makeProvider({});
    await expect(provider.createEmbeddings({})).rejects.toThrow(/texts\[\] required/);
    await expect(provider.createEmbeddings({ texts: [] })).rejects.toThrow(/texts\[\] required/);
  });
});

function wavArrayBufferResponse(bytes) {
  return { ok: true, arrayBuffer: async () => new Uint8Array(bytes).buffer };
}

describe("LocalAIProvider.synthesizeSpeech (mimics DeepgramProvider.synthesizeSpeech's exact shape)", () => {
  test("ensures the tts runner and returns {audioBuffer, audioBase64, mimeType, voice}", async () => {
    const { provider, orchestrator } = await makeProvider({ model: "piper-en-single", fetchImpl: async () => wavArrayBufferResponse([1, 2, 3, 4]) });

    const result = await provider.synthesizeSpeech({ text: "hello", voice: "en_US-lessac-medium" });

    expect(orchestrator.ensureRunnerCalls[0].runnerId).toBe("tts-piper-en-single");
    expect(result.mimeType).toBe("audio/wav");
    expect(result.voice).toBe("en_US-lessac-medium");
    expect(Buffer.isBuffer(result.audioBuffer)).toBe(true);
    expect(result.audioBuffer).toEqual(Buffer.from([1, 2, 3, 4]));
    expect(result.audioBase64).toBe(Buffer.from([1, 2, 3, 4]).toString("base64"));
  });

  test("falls back to the configured model as voice when none is given", async () => {
    const { provider } = await makeProvider({ model: "piper-en-single", fetchImpl: async () => wavArrayBufferResponse([1]) });
    const result = await provider.synthesizeSpeech({ text: "hi" });
    expect(result.voice).toBe("piper-en-single");
  });

  test("throws when text is missing", async () => {
    const { provider } = await makeProvider({});
    await expect(provider.synthesizeSpeech({})).rejects.toThrow(/text required/);
  });

  test("throws with the runner's HTTP status when not ok", async () => {
    const { provider } = await makeProvider({ fetchImpl: async () => ({ ok: false, status: 500, text: async () => "boom" }) });
    await expect(provider.synthesizeSpeech({ text: "hi" })).rejects.toThrow(/500/);
  });
});

describe("LocalAIProvider.streamSpeech (mimics DeepgramProvider.streamSpeech's async-generator contract)", () => {
  async function* textStream(chunks) {
    for (const c of chunks) yield c;
  }

  test("buffers text to sentence boundaries and yields one audio Buffer per sentence", async () => {
    const synthesizeCalls = [];
    const fetchImpl = async (url, opts) => {
      const body = JSON.parse(opts.body);
      synthesizeCalls.push(body.text);
      return wavArrayBufferResponse([synthesizeCalls.length]);
    };
    const { provider } = await makeProvider({ model: "piper-en-single", fetchImpl });

    const chunks = [];
    for await (const chunk of provider.streamSpeech(textStream(["Hello", ", world", ". Bye", "."]), {})) {
      chunks.push(chunk);
    }

    // The regex boundary (`.*?[.!?\n,;:]`, ported verbatim from DeepgramProvider.streamSpeech)
    // treats a comma as a sentence boundary too, same as Deepgram's own chunking -- so "Hello,"
    // flushes separately from "world.", not merged into one "Hello, world." sentence.
    expect(synthesizeCalls).toEqual(["Hello,", "world.", "Bye."]);
    expect(chunks.length).toBe(3);
    expect(Buffer.isBuffer(chunks[0])).toBe(true);
  });

  test("wires connectionTracker.connection.close() for barge-in, matching DeepgramProvider's contract", async () => {
    const fetchImpl = async () => wavArrayBufferResponse([1]);
    const { provider } = await makeProvider({ model: "piper-en-single", fetchImpl });
    const connectionTracker = {};

    const gen = provider.streamSpeech(textStream(["Hello. World. Third."]), { connectionTracker });
    const first = await gen.next();
    expect(first.done).toBe(false);
    expect(typeof connectionTracker.connection.close).toBe("function");

    connectionTracker.connection.close();
    const rest = await gen.next();
    expect(rest.done).toBe(true);
  });

  test("stops emitting once options.signal is already aborted", async () => {
    const fetchCalls = [];
    const fetchImpl = async () => { fetchCalls.push(1); return wavArrayBufferResponse([1]); };
    const { provider } = await makeProvider({ model: "piper-en-single", fetchImpl });
    const controller = new AbortController();
    controller.abort();

    const chunks = [];
    for await (const chunk of provider.streamSpeech(textStream(["Hello. World."]), { signal: controller.signal })) {
      chunks.push(chunk);
    }
    expect(chunks).toEqual([]);
    expect(fetchCalls).toEqual([]);
  });
});

/** Fake global-WebSocket-shaped client (onopen/onmessage/onclose/onerror, matching the WHATWG
 * API DeepgramProvider itself already relies on) -- not the Node "ws" package's EventEmitter API,
 * which isn't a dependency of this app (see LocalAIProvider.startLiveTranscription's own comment
 * on the bug this replaced). Injected via providerSettings.webSocketImpl. */
function makeFakeWebSocketImpl() {
  const instances = [];
  class FakeWebSocket {
    static OPEN = 1;
    static CLOSED = 3;
    // Real WebSocket exposes OPEN/CLOSED as instance-accessible constants too (via the
    // prototype, per the WHATWG spec) -- LocalAIProvider reads `ws.readyState === ws.OPEN`
    // the same way DeepgramProvider does, so the fake must match that shape exactly.
    OPEN = 1;
    CLOSED = 3;
    constructor(url) {
      this.url = url;
      this.readyState = FakeWebSocket.OPEN;
      this.sent = [];
      instances.push(this);
      queueMicrotask(() => this.onopen?.());
    }
    send(data) { this.sent.push(data); }
    close() { this.readyState = FakeWebSocket.CLOSED; this.onclose?.(); }
    emitServerMessage(obj) { this.onmessage?.({ data: JSON.stringify(obj) }); }
  }
  return { FakeWebSocket, instances };
}

describe("LocalAIProvider.startLiveTranscription (mimics DeepgramProvider's exact callback contract)", () => {
  test("onConnectionStateChange('open') fires once connected, and sendAudio/close drive the socket", async () => {
    const { FakeWebSocket, instances } = makeFakeWebSocketImpl();
    const provider = new LocalAIProvider(null, null);
    await provider.initialize({
      model: "moonshine-tiny",
      providerSettings: { orchestrator: makeFakeOrchestrator(), webSocketImpl: FakeWebSocket },
    });

    const states = [];
    const handle = await provider.startLiveTranscription({ callbacks: { onConnectionStateChange: (s) => states.push(s) } });

    expect(states).toEqual(["open"]);
    handle.sendAudio(Buffer.from([1, 2]));
    expect(instances[0].sent).toEqual([Buffer.from([1, 2])]);

    handle.close();
    expect(instances[0].sent).toContain("close");
    expect(states).toEqual(["open", "closed"]);
  });

  test("onSpeechStart fires on a speech_start event", async () => {
    const { FakeWebSocket, instances } = makeFakeWebSocketImpl();
    const provider = new LocalAIProvider(null, null);
    await provider.initialize({ model: "moonshine-tiny", providerSettings: { orchestrator: makeFakeOrchestrator(), webSocketImpl: FakeWebSocket } });

    let speechStarted = false;
    await provider.startLiveTranscription({ callbacks: { onSpeechStart: () => { speechStarted = true; } } });
    instances[0].emitServerMessage({ event: "speech_start" });

    expect(speechStarted).toBe(true);
  });

  test("onTranscript receives {text, isFinal, speechFinal, confidence} -- speechFinal mirrors isFinal since the runner has no finer signal", async () => {
    const { FakeWebSocket, instances } = makeFakeWebSocketImpl();
    const provider = new LocalAIProvider(null, null);
    await provider.initialize({ model: "moonshine-tiny", providerSettings: { orchestrator: makeFakeOrchestrator(), webSocketImpl: FakeWebSocket } });

    const transcripts = [];
    await provider.startLiveTranscription({ callbacks: { onTranscript: (t) => transcripts.push(t) } });
    instances[0].emitServerMessage({ event: "transcript", text: "hello world", isFinal: true, confidence: 0.9 });

    expect(transcripts).toEqual([{ text: "hello world", isFinal: true, speechFinal: true, confidence: 0.9 }]);
  });

  test("onMetadata receives the raw vad_stop event", async () => {
    const { FakeWebSocket, instances } = makeFakeWebSocketImpl();
    const provider = new LocalAIProvider(null, null);
    await provider.initialize({ model: "moonshine-tiny", providerSettings: { orchestrator: makeFakeOrchestrator(), webSocketImpl: FakeWebSocket } });

    const metadataEvents = [];
    await provider.startLiveTranscription({ callbacks: { onMetadata: (m) => metadataEvents.push(m) } });
    instances[0].emitServerMessage({ event: "vad_stop" });

    expect(metadataEvents).toEqual([{ event: "vad_stop" }]);
  });
});

describe("LocalAIProvider unsupported-modality stubs (§9 explicit scope decisions)", () => {
  test("batch transcribeAudio throws pointing at the realtime path", async () => {
    const { provider } = await makeProvider({});
    await expect(provider.transcribeAudio()).rejects.toThrow(/startLiveTranscription/);
  });

  test("analyzeImage, generateImage, generateVideo, generateMusic, generateSoundEffect, moderateContent all throw clearly rather than silently misbehaving", async () => {
    const { provider } = await makeProvider({});
    await expect(provider.analyzeImage()).rejects.toThrow(/not supported/);
    await expect(provider.generateImage()).rejects.toThrow(/not supported/);
    await expect(provider.generateVideo()).rejects.toThrow(/not supported/);
    await expect(provider.generateMusic()).rejects.toThrow(/not supported/);
    await expect(provider.generateSoundEffect()).rejects.toThrow(/not supported/);
    await expect(provider.moderateContent()).rejects.toThrow(/not supported/);
  });
});
