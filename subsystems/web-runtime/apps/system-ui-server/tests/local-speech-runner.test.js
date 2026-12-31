// Opt-in offline acceptance check. Uses only the synthetic sample and staged models.
import { test, expect } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { speechHealthy, socketFetch } from "../src/server/ai/LocalSpeech.js";
import { openRecognizer, streamPhonon } from "../src/server/ai/SpeechTransport.js";

const models = process.env.SPEECH_FIXTURES;
const source = import.meta.dir + "/../../../local-speech-server";
test.skipIf(!models)("real speech sockets, synthetic PCM, keyterms, final, two clauses and interrupt", async () => {
  const dir = await mkdtemp("/tmp/voice-");
  for (const kind of ["stt", "tts"]) {
    const socket = dir + "/appmage-speech-" + kind + ".sock";
    const args = kind === "stt" ? ["--moonshine-dir", models + "/moonshine-streaming-small"] : ["--phonon-dir", models + "/phonon-31m-en"];
    const child = Bun.spawn([source + "/target/release/appmage-local-speech-server", "--mode", kind, "--threads", "2", ...args], {
      env: { PATH: "/usr/bin", XDG_RUNTIME_DIR: dir }, stdout: "ignore", stderr: "ignore",
    });
    try {
      for (let i = 0; i < 150 && child.exitCode === null && !await speechHealthy(socket); i++) await Bun.sleep(80);
      expect(child.exitCode).toBeNull();
      expect(await speechHealthy(socket)).toBe(true);
      const res = await socketFetch(socket, "/v1/self-check", {
        method: "POST", body: "{}", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(20000),
      });
      expect(await res.json()).toMatchObject({ version: 1, kind, keepsUp: expect.any(Boolean) });
      if (kind === "stt") {
        const events = [];
        const conn = await openRecognizer({ socket }, { keyterms: ["meeting"], callbacks: {
          onSpeechStart: () => events.push("start"),
          onTranscript: data => { if (data.speechFinal && data.text) events.push("final"); },
          onUtteranceEnd: () => events.push("end"),
        } });
        try {
          const audio = Buffer.concat([await readFile(source + "/src/check.pcm"), Buffer.alloc(16000)]);
          // The microphone stays connected and supplies quiet samples between requests.
          for (let phrase = 1; phrase <= 2; phrase++) {
            for (let i = 0; i < audio.length; i += 800) expect(conn.sendAudio(audio.subarray(i, i + 800))).toBe(true);
            for (let i = 0; i < 200 && events.filter(e => e === "end").length < phrase; i++) await Bun.sleep(50);
            expect(events).toEqual(Array(phrase).fill(["start", "final", "end"]).flat());
          }
        } finally { conn.close(); }
      } else {
        const warm = await socketFetch(socket, "/v1/audio/speech", {
          method: "POST", body: JSON.stringify({ text: "Ready to help.", warmup: true, voice: "zoey" }),
          headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(4000),
        });
        expect(warm.status).toBe(200);
        expect((await warm.arrayBuffer()).byteLength).toBe(0);
        const provider = { _ensureRunner: async () => ({ socket }) };
        let clauses = 0;
        let size = 0;
        for await (const chunk of streamPhonon(provider, ["Hello. Good", " morning!"], { onClauseEnd: () => clauses++ })) {
          expect(chunk.length % 2).toBe(0);
          size += chunk.length;
        }
        expect(size).toBeGreaterThan(9600);
        expect(clauses).toBe(2);
        const tracker = {};
        const speech = streamPhonon(provider, ["Please stop speaking as soon as the first chunk arrives."], { connectionTracker: tracker });
        expect((await speech.next()).done).toBe(false);
        tracker.connection.close();
        expect((await speech.next()).done).toBe(true);
      }
    } finally {
      child.kill();
      await child.exited;
      await rm(socket, { force: true });
    }
  }
  await rm(dir, { recursive: true });
}, 420000);
