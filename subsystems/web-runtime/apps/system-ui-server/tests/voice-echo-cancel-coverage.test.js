import { describe, expect, test } from "bun:test";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PipeWireVoiceSession } from "../src/server/core/voice/PipeWireVoiceSession.js";

// Voice mode heard itself. The echo canceller's reference was a separate sink that
// only the voice session played into, so chimes, notifications, media and calls reached the
// microphone uncancelled. Measured in `just voice-aec-lab`: a notification played while voice
// mode listened came through at -9 dB against the user's voice; after the fix, -91 dB.

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../..");
const confPaths = [
  "mkosi.extra/etc/pipewire/pipewire.conf.d/60-echo-cancel.conf",
  "mkosi.extra/usr/share/factory/etc/pipewire/pipewire.conf.d/60-echo-cancel.conf",
];

/** The `name = value` pairs of one `<block> = { ... }` in the SPA-JSON config (no nesting inside). */
function block(text, name) {
  const match = new RegExp(`${name}\\s*=\\s*\\{([^{}]*)\\}`).exec(text);
  if (!match) return null;
  const out = {};
  for (const m of match[1].matchAll(/([\w.-]+)\s*=\s*("[^"]*"|\S+)/g)) out[m[1]] = m[2].replace(/^"|"$/g, "");
  return out;
}
const withoutComments = (text) => text.split("\n").map((l) => l.replace(/#.*$/, "")).join("\n");

describe("echo cancellation hears every sound, and runs only while needed", () => {
  for (const rel of confPaths) {
    test(`${rel}: the reference is everything the default sink plays`, async () => {
      const text = withoutComments(await readFile(path.join(repo, rel), "utf8"));
      expect(text).toMatch(/monitor\.mode\s*=\s*true/);
      // No playback stream: desktop audio never passes through (or waits on) the canceller.
      expect(block(text, "playback\\.props")).toBeNull();
    });

    test(`${rel}: costs nothing unless someone records the clean source`, async () => {
      const text = withoutComments(await readFile(path.join(repo, rel), "utf8"));
      const source = block(text, "source\\.props");
      const capture = block(text, "capture\\.props");
      const sink = block(text, "sink\\.props");
      expect(source["node.name"]).toBe("echo-cancel-source");
      // Not a smart filter: putting it in front of every capture kept it running for the
      // always-on wake word. Capture and reference stay passive.
      expect(text).not.toMatch(/filter\.smart\s*=\s*true/);
      expect(capture["node.passive"]).toBeUndefined();
      expect(sink["node.passive"]).toBeUndefined();
      // Mono end to end (3.3% of a core on a test laptop, against ~5% stereo). Not 16 kHz: the
      // canceller stopped cancelling at 16 kHz in the lab.
      expect(text).toMatch(/audio\.channels\s*=\s*1/);
      expect(sink["audio.channels"]).toBe("1");
      expect(text).not.toMatch(/audio\.rate\s*=\s*16000/);
      expect(capture["node.link-group"]).toBe(source["node.link-group"]);
      expect(sink["node.link-group"]).toBeTruthy();
      expect(sink["node.link-group"]).not.toBe(source["node.link-group"]);
    });
  }

  test("the factory copy matches /etc", async () => {
    const [a, b] = await Promise.all(confPaths.map((rel) => readFile(path.join(repo, rel), "utf8")));
    expect(b).toBe(a);
  });

  test("voice playback goes to the default sink; capture uses the clean source", () => {
    const session = new PipeWireVoiceSession({}, null, {}, {});
    const play = session._playbackArgs();
    const record = session._captureArgs();
    expect(play.some((a) => /^(--device|-d)\b/.test(a))).toBe(false);
    expect(record[record.indexOf("--target") + 1]).toBe("echo-cancel-source");
    expect(record.at(-1)).toBe("-");
  });

  test("nothing plays into echo-cancel-sink (it is the reference stream, not a sink)", async () => {
    const roots = ["subsystems/web-runtime/apps/system-ui-server/src", "subsystems/web-runtime/apps/agent/src"];
    const offenders = [];
    async function walk(dir) {
      let entries = [];
      try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) { if (e.name !== "node_modules") await walk(full); continue; }
        if (!/\.(m?js)$/.test(e.name) || e.name.endsWith(".transpiled.mjs")) continue;
        const text = await readFile(full, "utf8");
        const code = text.split("\n").filter((l) => !/^\s*(\/\/|\*)/.test(l)).join("\n");
        if (/echo-cancel-sink/.test(code)) offenders.push(path.relative(repo, full));
      }
    }
    for (const r of roots) await walk(path.join(repo, r));
    expect(offenders).toEqual([]);
  });
});
