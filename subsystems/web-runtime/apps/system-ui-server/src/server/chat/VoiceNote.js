import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { childEnvironment } from "../../../../user-session-server/src/runtime-kit/index.js";

const run = promisify(execFile);
export const VOICE_NOTE = { mimeType: "audio/ogg; codecs=opus", maxBytes: 11 * 1024 * 1024 };

/** What a page recorded (webm, mp4, ogg) as the file phones play as a voice message: Opus in Ogg, one channel. */
export async function toVoiceNote(recording, folder) {
  const work = await mkdtemp(path.join(folder, "voice-"));
  try {
    const from = path.join(work, "recording"), to = path.join(work, "voice.ogg");
    await writeFile(from, recording, { mode: 0o600 });
    await run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-i", from, "-vn", "-ac", "1", "-ar", "48000", "-c:a", "libopus", "-b:a", "32k", "-f", "ogg", to], { timeout: 60_000, env: childEnvironment() });
    return await readFile(to);
  } finally { await rm(work, { recursive: true, force: true }).catch(() => {}); }
}
