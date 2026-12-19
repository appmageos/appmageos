// subsystems/web-runtime/apps/system-ui-server/src/server/ai/providers/DeepgramProvider.js
//
// 100% AppBuilder Framework compatible Deepgram Provider.
// Full duplex streaming Speech-to-Text (nova-2/nova-3) and real-time streaming Text-to-Speech (Aura).

import { AIProviderBase } from "./AIProviderBase.js";
import { allowanceFromClose, allowanceFromBody } from "../aiAllowance.js";

const TTS_FLUSH_WAIT_MS = 15000;

export class DeepgramProvider extends AIProviderBase {
  /** Set when a listening connection with expected terms was refused (see startLiveTranscription). */
  static keytermsRefused = false;
  async initialize(config) {
    await super.initialize(config);
    if (!this.apiConfig.apiKey) {
      throw new Error("DeepgramProvider: API key is missing.");
    }
    this.baseUrl = this.providerSettings?.baseUrl || "https://api.deepgram.com/v1";
    this.wsBaseUrl = this.baseUrl.replace(/^http/, "ws");
    this.activeSockets = new Set();
  }

  async destroy() {
    for (const ws of this.activeSockets) {
      try {
        ws.closedByUs = true;
        ws.close();
      } catch {}
    }
    this.activeSockets.clear();
  }

  /** The Authorization header for Deepgram calls (AppMage Cloud signs with the account instead). */
  async _authorization() {
    return `Token ${this.apiConfig.apiKey}`;
  }

  /** A WebSocket to `url`, signed with _authorization() (header; a subprotocol only as a fallback). */
  async _openSocket(url) {
    const authorization = await this._authorization();
    try {
      return new WebSocket(url, { headers: { Authorization: authorization } });
    } catch (err) {
      this.log?.warn?.("[DeepgramProvider] Header auth failed, falling back to subprotocol", err);
      return new WebSocket(url, ["token", this.apiConfig.apiKey]);
    }
  }

  /**
   * Verify API key by making a lightweight model list query.
   */
  async verifyKey() {
    const url = `${this.baseUrl}/projects`;
    const response = await this.fetchWithRetry(url, {
      method: "GET",
      headers: {
        Authorization: await this._authorization(),
        "Content-Type": "application/json",
      },
    });
    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`Deepgram key verification failed (${response.status}): ${errText}`);
    }
    return true;
  }

  /**
   * --- LIVE TRANSCRIPTION (STT) ---
   * Full duplex real-time streaming STT over WebSocket.
   */
  async startLiveTranscription(options = {}) {
    const { callbacks = {}, configOverride = {} } = options;
    const requestedModel = String(configOverride.model || this.apiConfig.model || "nova-2").toLowerCase();
    const isSupportedDeepgramModel = requestedModel.startsWith("nova") || requestedModel === "general" || requestedModel === "enhanced" || requestedModel === "base";
    const model = isSupportedDeepgramModel ? requestedModel : "nova-2";
    if (!isSupportedDeepgramModel) {
      this.log?.warn?.(`DeepgramProvider: Unsupported streaming STT model '${requestedModel}', falling back to 'nova-2'`);
    }
    const language = configOverride.language || "en-US";
    const sampleRate = configOverride.sample_rate || 16000;

    const queryParams = new URLSearchParams({
      language,
      smart_format: "true",
      encoding: "linear16",
      channels: "1",
      sample_rate: String(sampleRate),
      interim_results: "true",
      endpointing: "300",
      // The end of an utterance by word timing (a gap of 1 s after the last word), which a noisy
      // mic does not hold open: Deepgram's silence endpoint (speech_final) never came on the VM's
      // mic, and a turn waited for a final result ~3 s after the person stopped (2026-12-08).
      utterance_end_ms: "1000",
      vad_events: "true",
      ...configOverride,
      model,
    });

    // Terms to expect (VoiceKeyterms: setting value names, app names), one parameter each:
    // keyterm on Nova-3 and Flux; the older models take keywords with a boost.
    // Spaces are sent as %20 (Deepgram: "a space must be properly URL-encoded"). A listening
    // connection the service refuses while terms are attached (closed before it opened) turns them
    // off for this process (keytermsRefused), so the reconnect listens without them; voice never
    // breaks for a hint.
    const keyterms = !DeepgramProvider.keytermsRefused && Array.isArray(options.keyterms) ? options.keyterms.filter((t) => typeof t === "string" && t.trim()).slice(0, 100) : [];
    const keytermModel = model.startsWith("nova-3") || model.startsWith("flux");
    const termQuery = keyterms.map((term) => `&${keytermModel ? "keyterm" : "keywords"}=${encodeURIComponent(keytermModel ? term.trim() : `${term.trim()}:2`)}`).join("");

    const url = `${this.wsBaseUrl}/listen?${queryParams.toString()}${termQuery}`;
    this.log.info(`[DeepgramProvider] Connecting to STT WebSocket: ${keyterms.length ? url.replace(/&(keyterm|keywords)=[^&]*/gu, "") + ` (+${keyterms.length} ${keytermModel ? "keyterms" : "keywords"})` : url}`);

    const ws = await this._openSocket(url);
    ws.binaryType = "arraybuffer";
    this.activeSockets.add(ws);

    let keepAliveTimer = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) {
        try { ws.send(JSON.stringify({ type: "KeepAlive" })); } catch {}
      }
    }, 5000);

    let audioFramesSent = 0;
    let emptyResults = 0;
    let droppedFrames = 0;
    // Audio that arrives while the socket is still connecting (the first frames of every
    // session, and everything during a reconnect) is held, up to ~3 s, and sent on open
    // instead of being dropped -- the start of what the user said used to be lost.
    const PENDING_LIMIT_BYTES = sampleRate * 2 * 3;
    let pending = [];
    let pendingBytes = 0;

    let opened = false;
    ws.onopen = () => {
      opened = true;
      this.log.info(`[DeepgramProvider] STT WebSocket OPENED successfully for model: ${model}`);
      for (const frame of pending) { try { ws.send(frame); audioFramesSent++; } catch {} }
      pending = [];
      pendingBytes = 0;
      callbacks.onConnectionStateChange?.("open");
    };

    ws.onclose = (event) => {
      clearInterval(keepAliveTimer);
      this.activeSockets.delete(ws);
      this.log.warn(`[DeepgramProvider] STT WebSocket CLOSED: code=${event.code} reason='${event.reason || ""}' wasClean=${event.wasClean}`);
      // AppMage Cloud's allowance ran out (the portal's Deepgram proxy closes with the refusal):
      // not a dropped connection to reconnect, and nothing to do with the expected terms.
      if (ws.refusalReported) return; // the AppMageRefusal frame already ended it
      const refusal = ws.closedByUs ? null : allowanceFromClose(event, { part: "stt" });
      if (refusal) {
        callbacks.onError?.(refusal);
        callbacks.onConnectionStateChange?.("closed", { refusal });
        return;
      }
      // Not when this side closed it first (a voice session stopped while still connecting).
      if (!opened && !ws.closedByUs && keyterms.length && !DeepgramProvider.keytermsRefused) {
        DeepgramProvider.keytermsRefused = true;
        this.log.warn(`[DeepgramProvider] listening refused with ${keyterms.length} expected terms; listening without them from now on`);
        // A WebSocket refusal carries no reason; the same request over HTTPS says why (dg-error).
        this._authorization().then((authorization) => fetch(url.replace(/^ws/u, "http").replace(/&(endpointing|utterance_end_ms|vad_events|interim_results)=[^&]*/gu, ""), { method: "POST", headers: { Authorization: authorization, "Content-Type": "audio/wav" }, body: new Uint8Array(0) }))
          .then(async (res) => this.log.warn(`[DeepgramProvider] listening with expected terms: HTTP ${res.status} ${res.headers.get("dg-error") || ""} ${(await res.text()).slice(0, 300)}`))
          .catch((err) => this.log.warn(`[DeepgramProvider] listening with expected terms: no reason (${err?.message})`));
      }
      callbacks.onConnectionStateChange?.("closed");
    };

    ws.onerror = (err) => {
      clearInterval(keepAliveTimer);
      this.log.error("[DeepgramProvider] STT WebSocket ERROR:", err);
      callbacks.onError?.(err);
    };

    ws.onmessage = (event) => {
      try {
        if (typeof event.data === "string") {
          const data = JSON.parse(event.data);
          this.log.debug(`[DeepgramProvider] STT payload type: ${data.type || "transcript"}`);
          // AppMage Cloud's allowance ran out mid-stream: the portal sends this frame, then closes
          // (4429/4402). Acted on at once; the close that follows is then not reported again.
          if (data.type === "AppMageRefusal") {
            const refusal = allowanceFromBody(data, { part: "stt" });
            if (refusal && !ws.refusalReported) {
              ws.refusalReported = true;
              callbacks.onError?.(refusal);
              callbacks.onConnectionStateChange?.("closed", { refusal });
            }
            return;
          }
          if (data.type === "SpeechStarted") {
            this.log.debug("[DeepgramProvider] SpeechStarted event received from Deepgram VAD", { emptyResultsSoFar: emptyResults });
            callbacks.onSpeechStart?.();
            callbacks.onUserSpeechStart?.();
          }

          const alt = data.channel?.alternatives?.[0];
          if (alt && callbacks.onTranscript) {
            const text = alt.transcript || "";
            // 2026-12-04 diagnosis: count results that came back empty, and say so when words return.
            if (!text) emptyResults += 1;
            else if (emptyResults) { this.log.info("[DeepgramProvider] Empty results before this transcript", { emptyResults }); emptyResults = 0; }
            if (text) {
              this.log.info(`[DeepgramProvider] Transcript received: "${text}" (isFinal=${data.is_final}, speechFinal=${data.speech_final}${data.from_finalize ? ", fromFinalize=true" : ""})`);
            }
            callbacks.onTranscript({
              text,
              isFinal: Boolean(data.is_final),
              speechFinal: Boolean(data.speech_final),
              // The final result a Finalize request asked for (the end of what was said).
              fromFinalize: Boolean(data.from_finalize),
              confidence: alt.confidence ?? 1.0,
              // Where these words sit in the audio sent (seconds), so the voice engine can tell
              // whether they were heard while the Assistant itself was speaking (echo).
              ...(typeof data.start === "number" ? { start: data.start, duration: Number(data.duration) || 0 } : {}),
            });
          }

          if (data.type === "UtteranceEnd") {
            this.log.info("[DeepgramProvider] UtteranceEnd", { lastWordEnd: data.last_word_end ?? null });
            callbacks.onUtteranceEnd?.({ lastWordEnd: typeof data.last_word_end === "number" ? data.last_word_end : null });
          }

          if (data.type === "Metadata" && callbacks.onMetadata) {
            callbacks.onMetadata(data);
          }
        }
      } catch (err) {
        this.log.error("Deepgram STT parse error:", err);
      }
    };

    return {
      sendAudio: (buffer) => {
        if (ws.readyState === WebSocket.OPEN) {
          audioFramesSent++;
          if (audioFramesSent === 1 || audioFramesSent % 250 === 0) {
            this.log.debug(`[DeepgramProvider] Sent ${audioFramesSent} audio frames to STT WebSocket`);
          }
          ws.send(buffer);
        } else if (ws.readyState === WebSocket.CONNECTING) {
          const size = buffer?.byteLength ?? buffer?.length ?? 0;
          pending.push(buffer);
          pendingBytes += size;
          while (pendingBytes > PENDING_LIMIT_BYTES && pending.length > 1) {
            const dropped = pending.shift();
            pendingBytes -= dropped?.byteLength ?? dropped?.length ?? 0;
          }
        } else {
          droppedFrames++;
          if (droppedFrames === 1 || droppedFrames % 100 === 0) {
            this.log.warn(`[DeepgramProvider] Cannot send audio frame: ws.readyState is ${ws.readyState} (dropped ${droppedFrames} frames)`);
          }
        }
      },
      close: () => {
        clearInterval(keepAliveTimer);
        this.activeSockets.delete(ws);
        ws.closedByUs = true;
        try {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "CloseStream" }));
          }
          ws.close();
        } catch {}
      },
      /** Ask for the final result of the audio sent so far now (Deepgram Finalize). */
      finalize: () => {
        if (ws.readyState !== WebSocket.OPEN) return false;
        try { ws.send(JSON.stringify({ type: "Finalize" })); return true; } catch { return false; }
      },
      keepAlive: () => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "KeepAlive" }));
        }
      },
    };
  }

  /**
   * --- STREAMING TTS ---
   * Full duplex real-time streaming TTS over WebSocket.
   * Feeds text tokens into Deepgram Live TTS and yields PCM audio chunks (<150ms latency).
   */
  async *streamSpeech(textStreamIterator, options = {}) {
    const requestedVoice = String(options.voice || this.apiConfig.model || "aura-2-thalia-en").toLowerCase();
    const voiceModel = requestedVoice.startsWith("aura") ? requestedVoice : "aura-2-thalia-en";
    const targetSampleRate = options.sample_rate || 16000;

    const queryParams = new URLSearchParams({
      model: voiceModel,
      encoding: "linear16",
      container: "none",
      sample_rate: String(targetSampleRate),
    });

    const url = `${this.wsBaseUrl}/speak?${queryParams.toString()}`;
    this.log.info(`[DeepgramProvider] TTS WebSocket URL: ${url}, targetSampleRate=${targetSampleRate}`);
    const ws = await this._openSocket(url);
    ws.binaryType = "arraybuffer";
    this.activeSockets.add(ws);

    if (options.connectionTracker) {
      options.connectionTracker.connection = ws;
    }

    const audioQueue = [];
    let resolveQueue = null;
    let isFinished = false;
    let streamError = null;

    const pushToQueue = (data) => {
      if (resolveQueue) {
        const resolve = resolveQueue;
        resolveQueue = null;
        resolve(data);
      } else {
        audioQueue.push(data);
      }
    };

    const sentClauses = [];
    // Close is sent once the last clause's audio has all arrived (its Flushed), never right after
    // its Flush: Deepgram stops at Close, and the end of the reply could be lost.
    let textDone = false;
    const closeWhenSpoken = () => {
      if (textDone && sentClauses.length === 0 && ws.readyState === WebSocket.OPEN) {
        try { ws.send(JSON.stringify({ type: "Close" })); } catch {}
      }
    };
    const sendClause = (text) => {
      ws.send(JSON.stringify({ type: "Speak", text }));
      ws.send(JSON.stringify({ type: "Flush" }));
      sentClauses.push(text.trim());
    };

    ws.onclose = (event) => {
      this.activeSockets.delete(ws);
      // AppMage Cloud's allowance ran out mid-reply: the stream ends with that refusal.
      const refusal = allowanceFromClose(event, { part: "tts" });
      if (refusal && !streamError) streamError = refusal;
      isFinished = true;
      pushToQueue(null);
    };

    ws.onmessage = (event) => {
      if (event.data instanceof ArrayBuffer) {
        const buf = Buffer.from(event.data);
        if (buf.byteLength > 0) {
          pushToQueue(buf);
        }
      } else if (typeof event.data === "string") {
        try {
          const msg = JSON.parse(event.data);
          // AppMage Cloud's allowance ran out mid-reply (then the close): the stream ends with it.
          if (msg.type === "AppMageRefusal") {
            const refusal = allowanceFromBody(msg, { part: "tts" });
            if (refusal && !streamError) streamError = refusal;
            return;
          }
          if (msg.type === "Flushed") {
            // Flushed replies come in the order the clauses were sent: this one ends the
            // audio of the oldest clause still waiting (caption anchoring).
            pushToQueue({ type: "flushed", text: sentClauses.shift() ?? "" });
            closeWhenSpoken();
          }
        } catch {}
      }
    };

    ws.onerror = (err) => {
      // ws's onerror hands back the raw Event, not the Error -- the actual
      // failure (code, message, reason) lives on err.error/err.message.
      const detail = err?.error ?? err?.message ?? err;
      this.manager?.log?.error?.("[DeepgramProvider] TTS Error:", detail);
      streamError = detail;
      pushToQueue(null);
    };

    const waitForOpen = new Promise((resolve, reject) => {
      if (ws.readyState === WebSocket.OPEN) return resolve();
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", (e) => reject(e), { once: true });
    });

    // Background sender for text deltas
    (async () => {
      try {
        await waitForOpen;
        let textBuffer = "";

        for await (const textChunk of textStreamIterator) {
          if (!this.activeSockets.has(ws) || ws.readyState !== WebSocket.OPEN) break;
          if (typeof textChunk === "string" && textChunk.length > 0) {
            textBuffer += textChunk;
            const boundaryMatch = textBuffer.match(/(.*?[.!?\n,;:])(.*)/s);
            if (boundaryMatch) {
              const sendable = boundaryMatch[1].trim();
              const remainder = boundaryMatch[2];
              if (sendable.length > 0 && ws.readyState === WebSocket.OPEN) {
                sendClause(sendable + " ");
                textBuffer = remainder;
              }
            }
          }
        }

        if (textBuffer.trim().length > 0 && ws.readyState === WebSocket.OPEN) {
          sendClause(textBuffer.trim());
        }

        textDone = true;
        closeWhenSpoken();
        // A Flushed that never comes must not hold the reply open for good.
        if (sentClauses.length) setTimeout(() => { sentClauses.length = 0; closeWhenSpoken(); }, TTS_FLUSH_WAIT_MS).unref?.();
      } catch (err) {
        if (err.name !== "AbortError") {
          this.manager?.log?.error?.("[DeepgramProvider] TTS Text Iterator error:", err);
        }
      }
    })();

    // Yield incoming audio chunks from queue
    try {
      while (!isFinished || audioQueue.length > 0) {
        if (streamError) throw streamError;
        let chunk;
        if (audioQueue.length > 0) {
          chunk = audioQueue.shift();
        } else {
          chunk = await new Promise((resolve) => {
            resolveQueue = resolve;
          });
        }

        if (chunk === null) {
          // An allowance refusal is said (aiAllowance.js), never swallowed like a hiccup.
          if (streamError?.code === "USAGE_LIMIT" || streamError?.code === "POOL_EMPTY") throw streamError;
          break;
        }
        if (chunk && chunk.type === "flushed") {
          // Every audio byte of that clause has been yielded before this point.
          try { options.onClauseEnd?.(chunk.text); } catch {}
        } else if (Buffer.isBuffer(chunk)) {
          yield chunk;
        }
      }
    } finally {
      this.activeSockets.delete(ws);
      try {
        ws.close();
      } catch {}
      if (options.connectionTracker) {
        options.connectionTracker.connection = null;
      }
    }
  }

  /**
   * Batch Speech-to-Text REST fallback
   */
  async transcribeAudio(options = {}) {
    const { audioBase64, audioBuffer, mimeType = "audio/wav", model = "nova-2", language = "en" } = options;
    if (!audioBase64 && !audioBuffer) {
      throw new Error("Deepgram transcribeAudio: audioBase64 or audioBuffer is required.");
    }

    const buffer = audioBuffer || Buffer.from(audioBase64, "base64");
    const sttModel = this.apiConfig.model && this.apiConfig.model.startsWith("nova") ? this.apiConfig.model : (model || "nova-2");

    const queryParams = new URLSearchParams({
      model: sttModel,
      smart_format: "true",
      punctuate: "true",
    });
    if (language) queryParams.set("language", language);

    const url = `${this.baseUrl}/listen?${queryParams.toString()}`;
    const response = await this.fetchWithRetry(url, {
      method: "POST",
      headers: {
        Authorization: await this._authorization(),
        "Content-Type": mimeType,
      },
      body: buffer,
    });

    if (!response.ok) {
      const body = await response.text();
      const refusal = allowanceFromBody(body, { part: "stt" });
      if (refusal) throw refusal;
      throw new Error(`Deepgram transcribeAudio error (${response.status}): ${body}`);
    }

    const data = await response.json();
    const transcript = data.results?.channels?.[0]?.alternatives?.[0]?.transcript?.trim() || "";
    const confidence = data.results?.channels?.[0]?.alternatives?.[0]?.confidence ?? 1.0;

    return {
      text: transcript,
      confidence,
      model: sttModel,
      duration: data.metadata?.duration,
    };
  }

  /**
   * Batch Text-to-Speech REST fallback
   */
  async synthesizeSpeech(options = {}) {
    const { text, voice = "aura-2-thalia-en", encoding = "mp3", sample_rate } = options;
    if (!text) throw new Error("Deepgram synthesizeSpeech: text is required.");

    const voiceModel = voice.startsWith("aura-") ? voice : "aura-2-thalia-en";
    const queryParams = new URLSearchParams({
      model: voiceModel,
      encoding: encoding === "mp3" ? "mp3" : "linear16",
    });
    if (encoding === "wav" || encoding === "linear16") {
      queryParams.set("container", "wav");
      queryParams.set("encoding", "linear16");
    }
    if (sample_rate) queryParams.set("sample_rate", String(sample_rate));

    const url = `${this.baseUrl}/speak?${queryParams.toString()}`;
    const response = await this.fetchWithRetry(url, {
      method: "POST",
      headers: {
        Authorization: await this._authorization(),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ text }),
    });

    if (!response.ok) {
      const body = await response.text();
      const refusal = allowanceFromBody(body, { part: "tts" });
      if (refusal) throw refusal;
      throw new Error(`Deepgram synthesizeSpeech error (${response.status}): ${body}`);
    }

    const arrayBuf = await response.arrayBuffer();
    const buffer = Buffer.from(arrayBuf);
    return {
      audioBuffer: buffer,
      audioBase64: buffer.toString("base64"),
      mimeType: encoding === "mp3" ? "audio/mp3" : "audio/wav",
      voice: voiceModel,
    };
  }
}
