import { describe, expect, test } from "bun:test";
import Audio, { getRunningCaptureSources, parsePactlSourceOutputs } from "../src/server/helpers/os-config/Audio.js";
import { DeepgramProvider } from "../src/server/ai/providers/DeepgramProvider.js";

const node = (id, state, props) => ({ id, info: { state, props } });

describe("Shared Microphone and Privacy Indicator Pipeline", () => {
  test("identifies concurrent multiple capture streams from PipeWire graph", () => {
    const graph = [
      node(56, "running", { "media.class": "Audio/Source", "node.name": "alsa_input.pci-stereo" }),
      node(65, "running", {
        "media.class": "Stream/Input/Audio",
        "application.name": "AppMageOS wake-word detection",
        "node.name": "appmage-wakeword-capture",
      }),
      node(70, "running", {
        "media.class": "Stream/Input/Audio",
        "application.name": "Google Chrome",
        "node.name": "chromium-input",
      }),
      node(82, "running", {
        "media.class": "Stream/Input/Audio",
        "application.name": "discord",
        "node.name": "discord-webrtc",
      }),
      node(95, "running", {
        "media.class": "Stream/Input/Audio",
        "application.name": "AppMageOS assistant voice",
        "node.name": "appmage-assistant-voice-capture",
      }),
    ];

    const sources = getRunningCaptureSources(graph);
    expect(sources.length).toBe(4);

    const wakeword = sources.find(s => s.nodeId === 65);
    expect(wakeword).toBeDefined();
    expect(wakeword.purpose).toBe("wake-word");
    expect(wakeword.localOnly).toBe(true);

    const chrome = sources.find(s => s.nodeId === 70);
    expect(chrome).toBeDefined();
    expect(chrome.applicationName).toBe("Google Chrome");
    expect(chrome.purpose).toBe("app");
    expect(chrome.localOnly).toBe(false);

    const discord = sources.find(s => s.nodeId === 82);
    expect(discord).toBeDefined();
    expect(discord.purpose).toBe("app");
    expect(discord.localOnly).toBe(false);

    const assistant = sources.find(s => s.nodeId === 95);
    expect(assistant).toBeDefined();
    expect(assistant.purpose).toBe("assistant");
    expect(assistant.localOnly).toBe(false);
  });

  test("identifies capture streams from pactl source-outputs", () => {
    const pactlOutput = `
Source Output #227
\tDriver: PipeWire
\tCorked: no
\tProperties:
\t\tapplication.name = "appmage-wakeword-detection"
\t\tnode.name = "appmage-wakeword-capture"
\t\tmedia.role = "production"
\t\tobject.id = "60"

Source Output #228
\tDriver: PipeWire
\tCorked: no
\tProperties:
\t\tapplication.name = "Google Chrome"
\t\tnode.name = "chromium-input"
\t\tmedia.role = "phone"
\t\tobject.id = "61"

Source Output #229
\tDriver: PipeWire
\tCorked: yes
\tProperties:
\t\tapplication.name = "discord"
\t\tnode.name = "discord-webrtc"
\t\tobject.id = "62"
`;
    const sources = parsePactlSourceOutputs(pactlOutput);
    expect(sources.length).toBe(2); // discord is corked/paused, so only 2 active

    const wakeword = sources.find(s => s.applicationName === "appmage-wakeword-detection");
    expect(wakeword).toBeDefined();
    expect(wakeword.purpose).toBe("wake-word");
    expect(wakeword.localOnly).toBe(true);

    const chrome = sources.find(s => s.applicationName === "Google Chrome");
    expect(chrome).toBeDefined();
    expect(chrome.purpose).toBe("app");
    expect(chrome.localOnly).toBe(false);
  });

  test("isolates sink monitor streams and appmage-streamd remote streaming", () => {
    const pactlOutput = `
Source Output #301
\tDriver: PipeWire
\tCorked: no
\tProperties:
\t\tapplication.name = "appmage-streamd"
\t\tnode.name = "pulsesrc"
\t\tmedia.name = "pulsesrc"
\t\tobject.id = "110"

Source Output #302
\tDriver: PipeWire
\tCorked: no
\tProperties:
\t\tapplication.name = "obs"
\t\tnode.name = "alsa_output.pci-stereo.monitor"
\t\tmedia.name = "Capture from Monitor of Built-in Audio Analog Stereo"
\t\tobject.id = "111"

Source Output #303
\tDriver: PipeWire
\tCorked: no
\tProperties:
\t\tapplication.name = "appmage-wakeword-detection"
\t\tnode.name = "appmage-wakeword-capture"
\t\tmedia.role = "production"
\t\tobject.id = "112"
`;
    const sources = parsePactlSourceOutputs(pactlOutput);
    expect(sources.length).toBe(3);

    const streamd = sources.find(s => s.applicationName === "appmage-streamd");
    expect(streamd).toBeDefined();
    expect(streamd.purpose).toBe("remote-streaming");

    const obsMonitor = sources.find(s => s.applicationName === "obs");
    expect(obsMonitor).toBeDefined();
    expect(obsMonitor.purpose).toBe("monitor-playback");

    const wakeword = sources.find(s => s.applicationName === "appmage-wakeword-detection");
    expect(wakeword).toBeDefined();
    expect(wakeword.purpose).toBe("wake-word");

    // Pure microphone capture sources must exclude remote streaming and monitor captures:
    const micSources = sources.filter(s => s.purpose !== "remote-streaming" && s.purpose !== "monitor-playback");
    expect(micSources.length).toBe(1);
    expect(micSources[0].purpose).toBe("wake-word");

    const wakeOnly = micSources.length > 0 && micSources.every(s => s.purpose === "wake-word");
    expect(wakeOnly).toBe(true); // Wakeword alone should stay cyan/blue, unaffected by streamd
  });

  test("Audio helper correctly tracks mic sources and remote streaming in applySources", () => {
    const mockService = {
      identity: { getCurrentUser: () => ({ username: "appmage", uid: 953 }) },
      appServer: { io: { emit: () => {} }, eventManager: { emit: () => {} } },
      emitToAllSessions: () => {}
    };
    const audio = new Audio(mockService);
    audio.onDestroy(); // stop any background process or timers

    const sampleSources = [
      { nodeId: 81, applicationName: "appmage-wakeword-detection", purpose: "wake-word" },
      { nodeId: 110, applicationName: "appmage-streamd", purpose: "remote-streaming" },
      { nodeId: 111, applicationName: "obs", purpose: "monitor-playback" }
    ];
    audio._applySources(sampleSources);

    expect(audio.getMicrophoneInUse()).toBe(true);
    expect(audio.getMicrophoneCaptureSources().length).toBe(1);
    expect(audio.getMicrophoneCaptureSources()[0].purpose).toBe("wake-word");
    expect(audio.getRemoteStreamingActive()).toBe(true);

    // When 3rd party app opens mic
    const withChrome = [
      { nodeId: 81, applicationName: "appmage-wakeword-detection", purpose: "wake-word" },
      { nodeId: 99, applicationName: "Google Chrome", purpose: "app" },
      { nodeId: 110, applicationName: "appmage-streamd", purpose: "remote-streaming" }
    ];
    audio._applySources(withChrome);
    expect(audio.getMicrophoneInUse()).toBe(true);
    expect(audio.getMicrophoneCaptureSources().length).toBe(2);
    expect(audio.getMicrophoneCaptureSources().some(s => s.applicationName === "Google Chrome")).toBe(true);

    // When all apps close
    audio._applySources([]);
    expect(audio.getMicrophoneInUse()).toBe(false);
    expect(audio.getMicrophoneCaptureSources().length).toBe(0);
    expect(audio.getRemoteStreamingActive()).toBe(false);
  });

  test("DeepgramProvider falls back to nova-2 when given non-Deepgram model like whisper-1", async () => {
    const provider = new DeepgramProvider();
    await provider.initialize({ apiKey: "test-fake-key", model: "whisper-1" });

    let interceptedUrl = null;
    globalThis.WebSocket = class MockWebSocket {
      constructor(url) {
        interceptedUrl = url;
        this.readyState = 1; // OPEN
      }
      send() {}
      close() {}
    };

    const stt = await provider.startLiveTranscription({
      configOverride: { model: "whisper-1" },
    });
    stt.close();

    expect(interceptedUrl).toBeDefined();
    expect(interceptedUrl).toContain("model=nova-2");
    expect(interceptedUrl).not.toContain("model=whisper-1");
  });

  test("DeepgramProvider preserves valid nova-2 and nova-3 streaming models", async () => {
    const provider = new DeepgramProvider();
    await provider.initialize({ apiKey: "test-fake-key", model: "nova-2" });

    let interceptedUrl = null;
    globalThis.WebSocket = class MockWebSocket {
      constructor(url) {
        interceptedUrl = url;
        this.readyState = 1;
      }
      send() {}
      close() {}
    };

    const stt = await provider.startLiveTranscription({
      configOverride: { model: "nova-3" },
    });
    stt.close();

    expect(interceptedUrl).toBeDefined();
    expect(interceptedUrl).toContain("model=nova-3");
  });
});
