// Runs only in the private audio lab. The shell discards service diagnostics.
import { readFile } from "node:fs/promises";
import { PipeWireVoiceSession } from "/usr/share/appmage/web-runtime/apps/system-ui-server/src/server/core/voice/PipeWireVoiceSession.js";
import { speechBin, speechFolder, speechHealthy, speechSocket } from "/usr/share/appmage/web-runtime/apps/system-ui-server/src/server/ai/LocalSpeech.js";
import { openRecognizer, streamPhonon } from "/usr/share/appmage/web-runtime/apps/system-ui-server/src/server/ai/SpeechTransport.js";

const now = () => performance.now();
const children = [];
const runners = [];
const times = {};
let peak = 0;
let atPeak;
let bufferMs;
let stage = "isolation";

function launch(cmd, stdin = "ignore", stdout = "ignore") {
  const child = Bun.spawn(cmd, { stdin, stdout, stderr: "ignore" });
  children.push(child);
  return child;
}

async function command(args) {
  const child = launch(args, "ignore", "pipe");
  const text = await new Response(child.stdout).text();
  if (await child.exited !== 0) throw new Error("Audio graph unavailable");
  return text;
}

async function until(condition, timeout = 5000) {
  const deadline = now() + timeout;
  while (now() < deadline) {
    if (await condition()) return;
    await Bun.sleep(20);
  }
  throw new Error("Probe timed out");
}

async function start(kind, id) {
  const socket = speechSocket(kind);
  const child = launch([speechBin, "--mode", kind, "--threads", "2",
    kind === "stt" ? "--moonshine-dir" : "--phonon-dir", speechFolder(id)]);
  runners.push({ child, kind });
  await until(() => speechHealthy(socket), 8000);
  return { socket };
}

async function sampleMemory() {
  const sizes = await Promise.all(runners.map(async ({ child, kind }) => {
    const data = await readFile("/proc/" + child.pid + "/smaps_rollup", "utf8");
    const fields = Object.fromEntries([...data.matchAll(/^(Pss|Pss_Anon|Pss_File|Pss_Shmem|Private_Dirty|Private_Clean|Shared_Dirty|Shared_Clean):\s+(\d+)/gm)]
      .map(([, key, value]) => [key, Number(value)]));
    if (!fields.Pss) throw new Error("Missing runner PSS");
    return [kind, fields];
  }));
  const total = sizes.reduce((sum, [, fields]) => sum + fields.Pss, 0);
  if (total > peak) {
    peak = total;
    atPeak = Object.fromEntries(sizes);
  }
}

// Same 10 ms, 1% RMS threshold for the microphone tail and the first audible output.
function active(bytes, samples) {
  for (let i = 0; i + samples * 2 <= bytes.length; i += samples * 2) {
    let sum = 0;
    for (let n = 0; n < samples; n++) sum += bytes.readInt16LE(i + n * 2) ** 2;
    if (sum / samples > (32768 * 0.01) ** 2) return true;
  }
  return false;
}

async function monitor(child) {
  let tail = Buffer.alloc(0);
  for await (const part of child.stdout) {
    const bytes = Buffer.concat([tail, part]);
    if (times.reply && active(bytes, 240)) {
      times.sound = now();
      return;
    }
    tail = bytes.subarray(bytes.length - bytes.length % 480);
  }
}

const route = {
  sttProvider: "local-ai-engine", ttsProvider: "local-ai-engine",
  sttModel: "moonshine-streaming-small", ttsModel: "phonon-31m-en", ttsVoice: "zoey",
  restart: async () => false, failed() {},
};
let tts;
const manager = {
  async startLiveTranscription(model, options) {
    if (model !== route.sttModel || options.provider !== route.sttProvider) throw new Error("Unexpected route");
    const [stt, voice] = await Promise.all([start("stt", model), start("tts", route.ttsModel)]);
    tts = voice;
    const { onTranscript } = options.callbacks;
    options.callbacks.onTranscript = data => {
      if (!times.final && data.speechFinal && data.text.trim()) times.final = now();
      onTranscript(data);
    };
    return openRecognizer(stt, options);
  },
  streamSpeech(model, input, options) {
    if (model !== route.ttsModel || options.provider !== route.ttsProvider) throw new Error("Unexpected route");
    const provider = { async _ensureRunner() {
      times.sentence ??= now();
      if (!await speechHealthy(tts.socket)) throw new Error("Speech runner unavailable");
      return tts;
    } };
    return streamPhonon(provider, input, { ...options, onSpeechTiming(event, ms) {
      times[event] ??= now();
      if (ms) bufferMs ??= ms;
    } });
  },
};

class ProbeSession extends PipeWireVoiceSession {
  _spawnPlayback() {
    super._spawnPlayback();
    times.player = now();
  }

  _queueAudio(bytes) {
    times.buffered ??= now();
    super._queueAudio(bytes);
  }

  _writePlayback(bytes) {
    times.write ??= now();
    super._writePlayback(bytes);
  }

  _wireEngine() {
    // Force the route under test. No cloud fallback, user history, chat model or tools.
    this.engine.localSpeech = route;
    this.engine.setTurnGate(() => false);
    super._wireEngine();
  }

  _wireCapture(child) {
    child.stdout.on("data", bytes => {
      if (times.input && !times.final && active(bytes, 160)) times.lastVoice = now();
    });
    super._wireCapture(child);
  }
}

async function measure() {
  if (process.env.XDG_RUNTIME_DIR !== "/tmp/voice" || !process.env.APPSPEECH_ISOLATED) throw new Error("Private lab required");
  stage = "audio devices";
  await until(async () => (await command(["pw-link", "-i"])).includes("lab-mic:input_MONO"));
  const output = launch(["pacat", "--record", "--device=lab-speaker.monitor", "--raw", "--rate=24000",
    "--channels=1", "--format=s16le", "--latency-msec=20"], "ignore", "pipe");
  monitor(output).catch(() => {});
  const app = {
    getService: async name => name === "AIInferenceService" ? { manager } : null,
    io: { emit: (_, data) => {
      if (data.status === "listening" && !times.listening) times.listening = now();
    } },
  };
  const session = new ProbeSession(app, {}, route, { threadId: "voice-probe-local" });
  session.switches = { follow() { return this; }, read: async () => {}, close() {} };
  stage = "listening";
  times.button = now();
  await session.start();
  if (!times.listening) throw new Error("No listening event");
  stage = "capture graph";
  await until(async () => {
    const links = await command(["pw-link", "-l"]);
    return links.includes("echo-cancel-source:") && links.includes("echo-cancel-capture:") &&
      links.includes("appmage-assistant-voice-capture:");
  });
  const input = launch(["pw-cat", "--playback", "--raw", "--rate=16000", "--channels=1", "--channel-map=MONO",
    "--format=s16", "-P", "{ node.name = lab-user node.autoconnect = false }", "-"], "pipe");
  const clip = await readFile("check.pcm");
  input.stdin.write(Buffer.concat([Buffer.alloc(9600), clip, Buffer.alloc(64000)]));
  input.stdin.end();
  stage = "fixture link";
  await until(async () => {
    const port = (await command(["pw-link", "-o"])).split("\n").find(p => /^lab-user:output_(MONO|FC)$/.test(p.trim()));
    if (!port) return false;
    await command(["pw-link", port.trim(), "lab-mic:input_MONO"]);
    return true;
  });
  times.input = now();
  stage = "recognition";
  await until(async () => { await sampleMemory(); return times.final; }, 12000);
  if (!times.lastVoice || times.lastVoice - times.input < 1500) throw new Error("No complete input");
  stage = "speaker monitor";
  times.reply = now();
  session.engine.deliverReply("The meeting is on your calendar.");
  await until(async () => { await sampleMemory(); return times.sound; }, 10000);
  const result = {
    mode: "isolated-native-local",
    buttonToListeningMs: Math.round(times.listening - times.button),
    endOfSpeechToFinalTextMs: Math.round(times.final - times.lastVoice),
    textToFirstSoundMs: Math.round(times.sound - times.reply),
    peakRunnerPssKiB: peak,
    runnersAtPeakKiB: atPeak,
    bufferMs,
    fromReplyMs: Object.fromEntries(["player", "sentence", "request", "headers", "pcm", "buffered", "write", "sound"]
      .map(key => [key, Math.round(times[key] - times.reply)])),
  };
  await Bun.write("/tmp/probe-result", JSON.stringify(result) + "\n");
}

try { await measure(); }
catch {
  await Bun.write("/tmp/probe-result", JSON.stringify({ failedAt: stage }) + "\n");
  process.exitCode = 1;
} finally {
  for (const child of children) if (child.exitCode === null) child.kill();
  process.exit(process.exitCode || 0);
}
