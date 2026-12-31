// Bun's WebSocket and fetch both support Linux Unix-domain sockets.
import { socketFetch, speechSocket } from "./LocalSpeech.js";

export async function openRecognizer(handle, options, Socket = WebSocket) {
  const { callbacks = {}, keyterms = [] } = options;
  if (!handle.socket && Socket === WebSocket) throw new Error("Missing local speech socket");
  const ws = new Socket("ws+unix://" + handle.socket + ":/v1/stt");
  await new Promise((resolve, reject) => {
    const fail = () => {
      clearTimeout(timer);
      reject(new Error("Local recognizer unavailable"));
      try { ws.close(); } catch {}
    };
    const timer = setTimeout(fail, 5000);
    ws.onerror = ws.onclose = fail;
    ws.onopen = () => { clearTimeout(timer); resolve(); };
  });
  let closed = false;
  let closing = false;
  const disconnected = () => {
    if (closed) return;
    closed = true;
    callbacks.onConnectionStateChange?.("closed");
  };
  const fail = () => {
    if (closed) return;
    callbacks.onError?.(new Error("Local recognition stopped"));
    disconnected();
    ws.close();
  };
  ws.onclose = disconnected;
  ws.onerror = fail;
  ws.onmessage = event => {
    if (closed || closing) return;
    let msg;
    try { msg = JSON.parse(event.data); } catch { fail(); return; }
    switch (msg?.event) {
      case "speech_start":
        (callbacks.onSpeechStart || callbacks.onSpeechStarted)?.();
        break;
      case "transcript":
        if (typeof msg.text !== "string" || typeof msg.isFinal !== "boolean") return fail();
        callbacks.onTranscript?.({ text: msg.text, isFinal: msg.isFinal, speechFinal: msg.isFinal, confidence: msg.confidence ?? 1 });
        break;
      case "vad_stop":
        callbacks.onMetadata?.(msg);
        callbacks.onUtteranceEnd?.({ lastWordEnd: null });
        break;
      default: fail();
    }
  };
  const send = data => {
    if (closed || closing || ws.readyState !== ws.OPEN) return false;
    if (ws.bufferedAmount > 960000) { fail(); return false; }
    try { ws.send(data); return true; } catch { fail(); return false; }
  };
  const words = [];
  for (const term of keyterms) {
    if (typeof term !== "string" || !term.trim()) continue;
    if (words.length >= 100 || Buffer.byteLength([...words, term].join(",")) > 4096) break;
    words.push(term);
  }
  if (words.length && !send(JSON.stringify({ keyterms: words }))) throw new Error("Local recognition stopped");
  callbacks.onConnectionStateChange?.("open");
  return {
    sendAudio: send,
    finalize: () => send("finalize"),
    close() { if (!closed && !closing) { send("close"); closing = true; ws.close(); } },
    keepAlive() {},
  };
}

// Opportunistic and local only. Never claim the real reply's retry or
// wait for initialization on the path to listening.
export async function warmPhonon(voice, signal, request = socketFetch) {
  try {
    const response = await request(speechSocket("tts"), "/v1/audio/speech", {
      method: "POST", signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "Ready to help.", voice, warmup: true }),
    });
    await response.body?.cancel();
  } catch {
    // Optional warm-up. Real requests still report failures normally.
  }
}

async function* sentences(input) {
  let pending = "";
  for await (const chunk of input) {
    if (typeof chunk !== "string") continue;
    pending += chunk;
    let match;
    while ((match = /[.!?\n](?=\s|$)/u.exec(pending)) || pending.length > 500) {
      const n = match && match.index < 500 ? match.index + 1 : pending.lastIndexOf(" ", 500);
      const end = n > 0 ? n : 500;
      const sentence = pending.slice(0, end).trim();
      pending = pending.slice(end);
      if (sentence) yield sentence;
    }
  }
  if (pending.trim()) yield pending.trim();
}

async function* pcm(socket, text, options, signal) {
  options.onSpeechTiming?.("request");
  const response = await socketFetch(socket, "/v1/audio/speech", {
    method: "POST", signal: AbortSignal.any([signal, AbortSignal.timeout(120000)]),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text, voice: options.voice || "zoey", stream: true, busy: options.busy === true }),
  });
  const ms = Number(response.headers.get("X-Start-Buffer-Ms"));
  if (!response.ok || !response.headers.get("Content-Type")?.startsWith("audio/pcm;rate=24000;channels=1;format=s16le") || ![200, 450].includes(ms)) {
    await response.body?.cancel();
    throw new Error("Invalid local speech response");
  }
  options.onSpeechTiming?.("headers", ms);
  let pending = Buffer.alloc(0);
  let started = false;
  for await (const part of response.body) {
    if (signal.aborted) return;
    if (!started && !pending.length) options.onSpeechTiming?.("pcm");
    pending = Buffer.concat([pending, part]);
    if (!started && pending.length < ms * 48) continue;
    const size = pending.length & ~1;
    if (size) { started = true; yield pending.subarray(0, size); }
    pending = pending.subarray(size);
  }
  if (pending.length % 2 || (!started && !pending.length)) throw new Error("Incomplete local speech");
  if (pending.length && !signal.aborted) yield pending;
}

export async function* streamPhonon(provider, input, options) {
  const cancel = new AbortController();
  const signal = options.signal ? AbortSignal.any([cancel.signal, options.signal]) : cancel.signal;
  const tracker = options.connectionTracker;
  const connection = { close: () => cancel.abort() };
  if (tracker) tracker.connection = connection;
  try {
    for await (const text of sentences(input)) {
      let sent = false;
      for (let attempt = 0; !signal.aborted; attempt++) {
        try {
          const { socket } = await provider._ensureRunner("tts", options);
          if (signal.aborted) return;
          for await (const part of pcm(socket, text, options, signal)) {
            if (signal.aborted) return;
            sent = true;
            yield part;
          }
          break;
        } catch {
          if (signal.aborted) return;
          if (attempt || !await options.localSpeech?.restart("tts")) {
            options.localSpeech?.failed();
            throw new Error("Local speech unavailable");
          }
          // Replaying an audible sentence would repeat words.
          if (sent) throw new Error("Local speech interrupted");
        }
      }
      if (signal.aborted) return;
      options.onClauseEnd?.(text);
    }
  } finally {
    cancel.abort();
    if (tracker?.connection === connection) tracker.connection = null;
  }
}
