// Speech is a per-conversation choice. Never forward a failed local request
// to a network provider or include its contents in a diagnostic.
import { phononVoice } from "./PhononVoices.js";
import { readFile, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { readJsonSafe, writeJsonAtomic } from "../../../../user-session-server/src/runtime-kit/index.js";
import { protectedStore } from "../helpers/user-data-paths.js";
import { environmentMedia } from "../helpers/availability.js";
import { SPEECH_MODELS, VOICE_REVISION } from "./SpeechModels.js";

// Both runners together peak at about 400 MiB (PSS). The rest stays for the person's own programs; more than this
// would make an 8 GB computer change between the local and the online voice from one conversation to the next.
export const FREE_MEMORY_MB = 1536;

export const speechBin = "/usr/lib/appmage/local-speech-server/appmage-local-speech-server";
export const speechFolder = id => "/usr/share/appmage/models/speech/" + id;
const models = SPEECH_MODELS.filter(entry => entry.bundled);

export function speechSocket(kind) {
  const dir = process.env.XDG_RUNTIME_DIR || "/run/user/" + process.getuid();
  if (!dir.startsWith("/") || /[:?#%]/.test(dir)) throw new Error("Invalid speech runtime directory");
  return dir + "/appmage-speech-" + kind + ".sock";
}

export function socketFetch(socket, path, options = {}) {
  // An implementation ignoring Bun's unix option would send speech to TCP.
  if (!globalThis.Bun || !socket?.startsWith("/")) throw new Error("Speech socket unavailable");
  return Bun.fetch("http://localhost" + path, { ...options, unix: socket, redirect: "error", proxy: null });
}

export async function speechHealthy(socket) {
  try {
    const res = await socketFetch(socket, "/health", { signal: AbortSignal.timeout(1000) });
    return res.ok && await res.text() === "ok";
  } catch { return false; }
}

async function verdict(machineId) {
  if (!machineId) machineId = (await readFile("/etc/machine-id", "utf8")).trim();
  if (!machineId) return {};
  const binary = await stat(speechBin);
  const key = createHash("sha256").update(JSON.stringify([machineId, binary.size, binary.mtimeMs, process.arch,
    models.map(m => m.variants[0].sha256), VOICE_REVISION, 2])).digest("hex");
  const file = protectedStore("speech-benchmark");
  const cached = await readJsonSafe(file, null).catch(() => null);
  return { file, key, ready: cached?.key === key ? cached.ready : undefined };
}

async function runners(orchestrator) {
  return Promise.all(models.map(async ({ kind, id }) => {
    const handle = await orchestrator.ensureRunner(kind + "-" + id, id, { evictionPriority: 5 });
    if (!handle.socket) throw new Error("Speech socket unavailable");
    return [kind, handle];
  }));
}

async function eligibility(orchestrator, appServer, agent, media, read, background, onEligible) {
  if (await media() !== "installed") return { reason: "live" };
  const user = agent.identity.requireCurrentUser();
  // Start retaining microphone frames as soon as the account and cached verdict
  // permit it. Neither a cold metrics sample nor runner startup blocks capture.
  const [state, locale, regional, metrics, profile] = await Promise.all([
    appServer.getService("AppMageAccountService").then(async service => {
      const status = await service.status();
      if (status.signedIn !== true) return null;
      const cached = await read(status.machineId);
      if (cached?.ready === true) await onEligible?.();
      return cached;
    }),
    agent.osConfig.getSettings("locale", user, { systemTime: false }),
    agent.osConfig.getSettings("regional", user, { systemTime: false }),
    appServer.getService("SystemMetricsService").then(async service => ({
      power: background ? service.getPowerState() : null,
      sample: await service.sampleNow({ maxAgeMs: 1000 }),
    })),
    orchestrator.hardwareProfiler.refresh(),
  ]);
  const language = regional?.language || locale?.language || regional?.locale || locale?.locale || "en";
  if (!state) return { reason: "sign-in" };
  if (!/^en(?:[-_.]|$)/i.test(language)) return { reason: "language" };
  const { sample, power } = metrics;
  const free = sample?.summary?.memory?.availableBytes;
  if (!Number.isFinite(free) || free < FREE_MEMORY_MB * 1024 ** 2 || !(Date.now() - sample.timestamp < 5000)) return { ...state, reason: "memory" };
  if (!Number.isFinite(profile.ramAvailableMb) || profile.ramAvailableMb < FREE_MEMORY_MB) return { ...state, reason: "memory" };
  return { ...state, power, summary: sample.summary };
}

export function quietForSpeechCheck(power, summary) {
  const powered = power?.externalPower?.online === true || power?.battery?.percentage > 30;
  return powered && summary?.cpuUsage < 35 && (summary.pressure?.cpu?.avg10 ?? 0) < 10
    && (summary.pressure?.memory?.avg10 ?? 0) < 1;
}

// Only the settings/startup task can run the synthetic benchmark. No conversation awaits it.
export function scheduleSpeechCheck(agent, delay, dependencies = {}) {
  const { media = environmentMedia, read = verdict, fetch = socketFetch, write = writeJsonAtomic } = dependencies;
  const owner = agent.localOrchestrator;
  clearTimeout(owner.speechCheckTimer);
  owner.speechCheckTimer = setTimeout(async () => {
    owner.speechCheckTimer = null;
    if (owner.checkingSpeech) return;
    owner.checkingSpeech = true;
    try {
      if ((await agent.settingsStore.read()).localSpeechEnabled !== true) return;
      const state = await eligibility(owner, agent.appServer, agent, media, read, true);
      if (state.reason && state.reason !== "live" && typeof state.ready !== "boolean") {
        // Signing in, English or free memory may come later, without a conversation or a click here.
        scheduleSpeechCheck(agent, 600000, dependencies);
        return;
      }
      if (state.reason || !state.key || typeof state.ready === "boolean") return;
      const voice = await agent.appServer.getService("RealtimeVoiceService");
      if (voice.session || agent._turnsRunning || !quietForSpeechCheck(state.power, state.summary)) {
        scheduleSpeechCheck(agent, 60000, dependencies);
        return;
      }
      changed(agent);
      const handles = await runners(owner);
      const signal = AbortSignal.timeout(20000);
      let ready = true;
      for (const [kind, handle] of handles) {
        if (voice.session || (await agent.settingsStore.read()).localSpeechEnabled !== true) {
          scheduleSpeechCheck(agent, 60000, dependencies);
          return;
        }
        const res = await fetch(handle.socket, "/v1/self-check", {
          method: "POST", body: "{}", headers: { "Content-Type": "application/json" }, signal,
        });
        if (!res.ok) return;
        const result = await res.json();
        if (result.version !== 1 || result.kind !== kind || typeof result.keepsUp !== "boolean") return;
        ready &&= result.keepsUp;
      }
      await write(state.file, { key: state.key, ready }, { mode: 0o600 });
    } catch {
      // No positive verdict means ordinary routing, including after an interrupted check.
    } finally { owner.checkingSpeech = false; changed(agent); }
  }, delay);
  owner.speechCheckTimer.unref?.();
}

function changed(agent) {
  agent.appServer?.io?.emit?.("local-voice-state-changed", {});
}

/** Whether the next conversation uses the voice on this computer, and if not, why. Starts nothing. */
export async function localVoiceState(agent, { media = environmentMedia, read = verdict } = {}) {
  const owner = agent.localOrchestrator;
  const inImage = owner && models.every(({ id }) => owner.registry?.getState?.(id)?.state === "downloaded");
  if (!inImage || await media() !== "installed") return { offered: false, state: "unavailable" };
  if ((await agent.settingsStore.read()).localSpeechEnabled !== true) return { offered: true, state: "off" };
  if (owner.checkingSpeech) return { offered: true, state: "checking" };
  const found = await eligibility(owner, agent.appServer, agent, media, read, false);
  if (found.ready === false) return { offered: true, state: "slow" };
  if (found.reason) return { offered: true, state: found.reason };
  if (found.ready !== true) return { offered: true, state: "waiting" };
  return { offered: true, state: owner.skipNextVoice ? "stopped" : "ready" };
}

export async function openLocalSpeech(orchestrator, appServer, agent, {
  media = environmentMedia, read = verdict, timeout, voice, capture,
} = {}) {
  if (!orchestrator) return null;
  if (orchestrator.skipNextVoice) {
    orchestrator.skipNextVoice = false;
    changed(agent);
    return null;
  }
  const states = orchestrator.getRunnerStates?.() ?? {};
  const warm = models.every(({ kind, id }) => {
    const runner = states[kind + "-" + id];
    return runner?.state === "ready" && Date.now() - (runner.lastUsedAt ?? Date.now()) < 120000;
  });
  const signal = AbortSignal.timeout(timeout ?? (warm ? 300 : 1500));
  async function prepare() {
    const state = await eligibility(orchestrator, appServer, agent, media, read, false,
      () => signal.aborted ? undefined : capture?.(signal));
    if (!state.reason && state.ready === undefined && agent.localOrchestrator && !orchestrator.checkingSpeech && !orchestrator.speechCheckTimer) {
      scheduleSpeechCheck(agent, 60000);
    }
    if (state.reason || state.ready !== true || signal.aborted) return null;
    // Finish a slow start for the following call. Do not change this call's provider.
    await runners(orchestrator);
    if (signal.aborted) return null;
    let restarted = false;
    return {
      sttModel: models.find(m => m.kind === "stt").id,
      ttsModel: models.find(m => m.kind === "tts").id,
      sttProvider: "local-ai-engine", ttsProvider: "local-ai-engine", ttsVoice: phononVoice(voice),
      failed() { orchestrator.skipNextVoice = true; changed(agent); },
      async restart(kind) {
        if (restarted) { this.failed(); return false; }
        restarted = true;
        const id = this[kind + "Model"];
        const runner = kind + "-" + id;
        try {
          await orchestrator.unloadRunner(runner);
          await orchestrator.ensureRunner(runner, id, { evictionPriority: 5 });
          return true;
        } catch { this.failed(); return false; }
      },
    };
  }
  return Promise.race([prepare(), new Promise(resolve => signal.addEventListener("abort", () => resolve(null), { once: true }))])
    .catch(() => null);
}
