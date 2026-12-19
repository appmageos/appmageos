// client/core/WebAudioClient.js
//
// 100% AppBuilder Framework compatible WebAudio client.
// Full duplex streaming microphone capture via AudioWorklet (16kHz PCM16)
// and seamless queued chunk playback with instant interruption / barge-in.

function arrayBufferToBase64(buffer) {
  let binary = "";
  const bytes = new Uint8Array(buffer);
  const len = bytes.byteLength;
  for (let i = 0; i < len; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToArrayBuffer(base64) {
  const binaryString = atob(base64);
  const len = binaryString.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binaryString.charCodeAt(i);
  }
  return bytes.buffer;
}

const PCM_WORKLET_CODE = `
  function PCMProcessor() {
    AudioWorkletProcessor.call(this);
    this.buffer = [];
  }
  PCMProcessor.prototype = Object.create(AudioWorkletProcessor.prototype);
  PCMProcessor.prototype.process = function(inputs, outputs, parameters) {
    const input = inputs[0];
    if (input && input.length > 0) {
      const channelData = input[0];
      this.port.postMessage(channelData);
    }
    return true;
  };
  registerProcessor('pcm-processor', PCMProcessor);
`;

export class WebAudioClient {
  constructor({ socket, log, targetSampleRate = 16000 } = {}) {
    this.socket = socket || (typeof window !== "undefined" ? (window.appClient?.socket || window.appClient?.rpcClient?.socket || window.__AB_SESSION__?.appClient?.socket) : null);
    this.log = log || console;
    this.targetSampleRate = targetSampleRate;

    // State
    this.audioContext = null;
    this.workletNode = null;
    this.mediaStream = null;
    this.isPlaying = false;
    this.isMuted = false;

    // Playback buffer & interruption tracking
    this.nextStartTime = 0;
    this.activeSources = new Set();
    this.listeners = new Map();

    // Volume / Amplitude tracking for 3D Mascot Lipsync
    this.onVolumeChange = null; // (rms: number) => void

    this._boundPlayAudioChunk = this.playAudioChunk.bind(this);
    this._boundHandleAgentResponse = this._handleAgentResponse.bind(this);
  }

  on(event, fn) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event).add(fn);
  }

  off(event, fn) {
    this.listeners.get(event)?.delete(fn);
  }

  emit(event, ...args) {
    this.listeners.get(event)?.forEach((fn) => {
      try { fn(...args); } catch (e) { this.log.error(`Event error (${event}):`, e); }
    });
  }

  async start() {
    if (this.audioContext) return;

    if (!this.socket) {
      this.socket = typeof window !== "undefined" ? (window.appClient?.socket || window.appClient?.rpcClient?.socket || window.__AB_SESSION__?.appClient?.socket) : null;
    }

    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    this.audioContext = new AudioContextClass();

    try {
      this.mediaStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
    } catch (e) {
      this.log.error("getUserMedia error:", e);
      this.emit("error", "Microphone access denied");
      throw e;
    }

    const blob = new Blob([PCM_WORKLET_CODE], { type: "application/javascript" });
    const url = URL.createObjectURL(blob);

    try {
      await this.audioContext.audioWorklet.addModule(url);
    } finally {
      URL.revokeObjectURL(url);
    }

    const source = this.audioContext.createMediaStreamSource(this.mediaStream);
    this.workletNode = new AudioWorkletNode(this.audioContext, "pcm-processor");

    // Connect source to worklet (no connection to destination = zero mic loopback)
    source.connect(this.workletNode);

    this.workletNode.port.onmessage = (event) => {
      // Full duplex continuous stream: stream audio to STT so user interruptions (barge-in) are detected instantly
      if (!this.socket || !this.isPlaying || this.isMuted) return;
      const float32Data = event.data;
      const pcm16Data = this.resampleAndConvert(float32Data, this.audioContext.sampleRate, this.targetSampleRate);
      const base64Audio = arrayBufferToBase64(pcm16Data);
      this.socket.emit("audio_in", { audio: base64Audio });
    };

    if (this.socket) {
      this.socket.on("audio_out", this._boundPlayAudioChunk);
      this.socket.on("agentResponse", this._boundHandleAgentResponse);
    }

    this.isPlaying = true;
    this.emit("start");
  }

  _handleAgentResponse(data) {
    if (!data) return;
    if (data.type === "interrupt") {
      this.interrupt();
      this.emit("interrupt");
    } else if (data.type === "voice_transcript") {
      this.emit("transcript", data);
    } else if (data.type === "status") {
      this.emit("status", data.status);
    }
  }

  // Instantly stop all currently playing audio chunks
  interrupt() {
    for (const source of this.activeSources) {
      try { source.stop(); } catch (e) {}
    }
    this.activeSources.clear();
    if (this.audioContext) {
      this.nextStartTime = this.audioContext.currentTime;
    }
    this.onVolumeChange?.(0);
  }

  async stop() {
    this.isPlaying = false;
    this.interrupt();

    if (this.workletNode) {
      try { this.workletNode.disconnect(); } catch {}
      this.workletNode = null;
    }

    if (this.mediaStream) {
      try { this.mediaStream.getTracks().forEach((track) => track.stop()); } catch {}
      this.mediaStream = null;
    }

    if (this.audioContext) {
      if (this.audioContext.state !== "closed") {
        try { await this.audioContext.close(); } catch {}
      }
      this.audioContext = null;
    }

    if (this.socket) {
      this.socket.off("audio_out", this._boundPlayAudioChunk);
      this.socket.off("agentResponse", this._boundHandleAgentResponse);
    }

    this.emit("stop");
  }

  resampleAndConvert(float32Audio, originalSampleRate, targetSampleRate) {
    if (originalSampleRate === targetSampleRate) {
      return this.floatTo16BitPCM(float32Audio);
    }

    const ratio = originalSampleRate / targetSampleRate;
    const newLength = Math.round(float32Audio.length / ratio);
    const result = new Float32Array(newLength);

    let offsetResult = 0;
    let offsetSource = 0;

    while (offsetResult < result.length) {
      const nextOffsetSource = Math.round((offsetResult + 1) * ratio);
      let accum = 0;
      let count = 0;
      for (let i = offsetSource; i < nextOffsetSource && i < float32Audio.length; i++) {
        accum += float32Audio[i];
        count++;
      }
      result[offsetResult] = accum / (count || 1);
      offsetResult++;
      offsetSource = nextOffsetSource;
    }

    return this.floatTo16BitPCM(result);
  }

  floatTo16BitPCM(float32Array) {
    const buffer = new ArrayBuffer(float32Array.length * 2);
    const view = new DataView(buffer);
    for (let i = 0; i < float32Array.length; i++) {
      const s = Math.max(-1, Math.min(1, float32Array[i]));
      view.setInt16(i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    }
    return buffer;
  }

  playAudioChunk(chunk) {
    if (!this.audioContext || !chunk || !this.isPlaying) return;

    let arrayBuffer = null;
    if (typeof chunk === "string") {
      arrayBuffer = base64ToArrayBuffer(chunk);
    } else if (chunk?.audio && typeof chunk.audio === "string") {
      arrayBuffer = base64ToArrayBuffer(chunk.audio);
    } else if (chunk instanceof ArrayBuffer) {
      arrayBuffer = chunk;
    } else if (chunk.buffer instanceof ArrayBuffer) {
      arrayBuffer = chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength);
    } else if (ArrayBuffer.isView(chunk)) {
      arrayBuffer = chunk.buffer;
    }

    if (!arrayBuffer || arrayBuffer.byteLength < 2) return;

    const view = new DataView(arrayBuffer);
    const numSamples = Math.floor(arrayBuffer.byteLength / 2);
    const float32 = new Float32Array(numSamples);
    let sum = 0;

    for (let i = 0; i < numSamples; i++) {
      const int16 = view.getInt16(i * 2, true);
      const sample = int16 / (int16 < 0 ? 0x8000 : 0x7fff);
      float32[i] = sample;
      sum += sample * sample;
    }

    // Measure live RMS energy for 3D mascot blendshape lipsync
    const rms = Math.sqrt(sum / (numSamples || 1));
    this.onVolumeChange?.(rms);

    const buffer = this.audioContext.createBuffer(1, float32.length, this.targetSampleRate);
    buffer.getChannelData(0).set(float32);

    const source = this.audioContext.createBufferSource();
    source.buffer = buffer;
    source.connect(this.audioContext.destination);

    const now = this.audioContext.currentTime;
    if (this.nextStartTime < now) {
      this.nextStartTime = now + 0.05; // 50ms jitter buffer lead
    }
    const startTime = this.nextStartTime;

    source.start(startTime);
    this.nextStartTime = startTime + buffer.duration;

    this.activeSources.add(source);
    source.onended = () => {
      this.activeSources.delete(source);
      if (this.activeSources.size === 0) {
        this.onVolumeChange?.(0);
      }
    };
  }
}