// What happens to a screenshot or recording after it is taken (copying is ClipboardRpc.write): save an edit, delete, GIF/WebM,
// trim, and the capture settings (remembered mode/region, timer, save folder and file names).
import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";
import { writeFile, rename, unlink, stat } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { resolveHomeFile, isCaptureFile, runTool, codeError, withCaptureDefaults, readCaptureSettings, nextCaptureFile, captureFolder } from "../helpers/capture-files.js";
import { verifyPngFile } from "../helpers/screenshot-capture.js";
import { readUserDirectories } from "../helpers/user-dirs.js";
import { byThePersonsSwitch } from "../helpers/person-only-settings.js";
import { moveToTrash } from "../helpers/trash.js";
import { verifyMp4File } from "../helpers/screencast-session.js";

const GROUP = "screenshot";
const relDir = z.string().min(1).max(256).regex(/^(?!\/)(?!.*(^|\/)\.\.(\/|$))[^\0]+$/, "a folder inside your home folder");
const settingsPatch = z.object({
  mode: z.enum(["selection", "screen", "window"]).optional(),
  media: z.enum(["screenshot", "screencast"]).optional(),
  region: z.object({ x: z.number().int(), y: z.number().int(), width: z.number().int().min(1), height: z.number().int().min(1) }).nullable().optional(),
  delay: z.number().int().min(0).max(10).optional(),
  showCursor: z.boolean().optional().describe("pointer in screenshots"),
  recordCursor: z.boolean().optional().describe("pointer in recordings"),
  mic: z.boolean().optional(),
  desktopAudio: z.boolean().optional(),
  countdown: z.boolean().optional(),
  frame: z.boolean().optional(),
  camera: z.literal(false).optional().describe("false: no camera picture in recordings"),
  saveDir: relDir.optional(),
  recordingDir: relDir.optional(),
  namePattern: z.string().min(1).max(120).optional(),
  recordingNamePattern: z.string().min(1).max(120).optional(),
  copyToClipboard: z.boolean().optional(),
  thumbnail: z.boolean().optional()
}).strict();

/** A free path next to `file` with a suffix: name-edited.png, name-edited-2.png ... */
async function freeSibling(file, suffix, ext = path.extname(file)) {
  const base = file.slice(0, file.length - path.extname(file).length);
  for (let i = 1; i < 1000; i++) {
    const candidate = `${base}-${suffix}${i > 1 ? `-${i}` : ""}${ext}`;
    if (!(await stat(candidate).catch(() => null))) return candidate;
  }
  throw codeError("NAME_EXHAUSTED", "No free file name");
}

export default class CaptureRpc extends BaseRpc {
  static ownerApps = ["org.appmage.Screenshot"];

  async home() {
    return (await this.appServer.getService("OSIdentityService")).requireCurrentUser().home;
  }

  async file(p) {
    return resolveHomeFile(p, await this.home());
  }

  fail(error, fallback) {
    return { success: false, code: error.code || fallback, error: error.message };
  }

  @rpcMethod({ permission: "system-only",
    risk: "read", everyday: true,
    description: "The screenshot and recording settings: last mode/media/region, timer (delay), pointer in screenshots (showCursor) and in recordings (recordCursor), microphone and desktop sound, countdown, recording frame, save folders and file name patterns ({date} {time} {app} {n}).",
    intents: ["screenshot settings", "where are screenshots saved", "screenshot timer", "screenshot file name"],
    schema: z.object({}).strict().optional()
  })
  async getSettings() {
    return readCaptureSettings(this.appServer);
  }

  @rpcMethod({ paths: { saveDir: "write, own names", recordingDir: "write, own names" }, permission: "system-only",
    risk: "local-write", everyday: true, check: "CaptureRpc.getSettings",
    description: "Change screenshot and recording settings. Folders are inside your home folder (e.g. \"Pictures/Screenshots\"); name patterns use {date} {time} {app} {n}. Reads them back.",
    intents: ["save screenshots to", "change the screenshot folder", "screenshot timer 5 seconds", "always show the pointer in screenshots", "leave the pointer out of recordings", "record with microphone",
      // 2026-12-07 run 170113, g.today.shot.timer: set the frozen-app wait instead.
      "give me five seconds before each screenshot", "wait a few seconds before taking a screenshot", "screenshot delay", "countdown before screenshots"],
    example: { delay: 5, saveDir: "Pictures/Screenshots" },
    schema: settingsPatch
  })
  async setSettings(patch) { return this.save(patch); }

  @rpcMethod({ permission: "system-only", agent: false,
    risk: "local-write",
    description: "Screenshot's own switch: the person's camera in their recordings, which one and in which corner.",
    ownerApps: ["org.appmage.Screenshot"],
    schema: z.object({ camera: z.boolean().optional(), cameraName: z.string().max(128).optional(), cameraCorner: z.enum(["bottom-right", "bottom-left", "top-right", "top-left"]).optional() }).strict()
  })
  async setCamera(patch) { return byThePersonsSwitch(() => this.save(patch)); }

  async save(patch) {
    const config = await this.appServer.getService("OSConfigurationService");
    // a mode saved here is the person's (or their agent's) choice, kept over the default (withCaptureDefaults)
    const saved = await config.updateSettingsStrict(GROUP, (current) => ({ ...current, ...patch, ...(patch.mode ? { modeChosen: true } : {}) }));
    const merged = withCaptureDefaults(saved);
    const verified = Object.entries(patch).every(([k, v]) => JSON.stringify(merged[k]) === JSON.stringify(v));
    return verified ? { success: true, settings: merged } : { success: false, code: "VERIFICATION_FAILED", error: "The settings did not read back as set" };
  }

  @rpcMethod({ permission: "system-only", evidence: "result",
    risk: "local-write",
    description: "Where the next screenshot or recording is saved, from the settings: { dir, file } (the folder is created).",
    schema: z.object({ kind: z.enum(["screenshot", "recording"]).default("screenshot"), app: z.string().max(128).optional(), ext: z.enum(["png", "mp4"]).optional() }).strict()
  })
  async nextCapturePath({ kind = "screenshot", app = "", ext } = {}) {
    try {
      return { success: true, ...(await nextCaptureFile({ home: await this.home(), settings: await this.getSettings(), kind, app, ext })) };
    } catch (error) {
      return this.fail(error, "NAME_EXHAUSTED");
    }
  }

  @rpcMethod({ paths: { path: "read" }, permission: "system-only",
    risk: "local-write", loses: { asCopy: false },
    description: "Save an edited screenshot (PNG as base64): over the original, or as a new copy next to it. The PNG is checked before it replaces anything.",
    schema: z.object({
      path: z.string().min(2).max(4096),
      pngBase64: z.string().min(16).max(15 * 1024 * 1024),
      asCopy: z.boolean().default(false)
    }).strict()
  })
  async saveImage({ path: p, pngBase64, asCopy = false }) {
    try {
      const file = await this.file(p);
      const target = asCopy ? await freeSibling(file, "edited", ".png") : file;
      const temp = `${target}.${randomUUID()}.tmp.png`;
      let verified;
      try {
        await writeFile(temp, Buffer.from(pngBase64, "base64"), { mode: 0o600, flush: true });
        verified = await verifyPngFile(temp).catch((error) => { throw codeError("NOT_A_PNG", `The edited image is not a valid PNG: ${error.message}`); });
        await rename(temp, target);
      } catch (error) {
        await unlink(temp).catch(() => {});
        throw error;
      }
      return { success: true, filepath: target, bytes: verified.bytes, pixel: { width: verified.width, height: verified.height } };
    } catch (error) {
      return this.fail(error, "SAVE_FAILED");
    }
  }

  @rpcMethod({ paths: { path: "write" }, permission: "system-only", evidence: "result",
    risk: "destructive",
    description: "Move a screenshot or recording the capture tools saved to the Trash (only files in their own folders). Name the exact file: the one just captured in this conversation, or ask which.",
    intents: ["delete that screenshot", "discard the recording"],
    schema: z.object({ path: z.string().min(2).max(4096) }).strict()
  })
  async deleteCapture({ path: p }) {
    try {
      const home = await this.home();
      const file = await this.file(p);
      const settings = await this.getSettings();
      const dirs = await readUserDirectories(home);
      const own = isCaptureFile(file, home, dirs) || [settings.saveDir, settings.recordingDir].some(dir => file.startsWith(captureFolder(home, dir, dirs).dir + path.sep));
      if (!own) return { success: false, code: "NOT_A_CAPTURE", error: "Only screenshots and recordings in their own folders can be deleted here" };
      // To the Trash, not unlinked: a wrong "delete that screenshot" can be put back
      // (2026-12-06: a guess at "that" removed two older screenshots for good).
      const moved = await moveToTrash(home, file, this.trashOptions || {});
      if (!moved.trashed) return { success: false, code: moved.code || "DELETE_FAILED", error: moved.message || "The file could not be moved to the Trash" };
      const gone = !(await stat(file).catch(() => null));
      return gone ? { success: true, path: file, deleted: true, trashed: true, trashName: moved.trashName, undo: "FileManagerRpc.restorePaths" } : { success: false, code: "VERIFICATION_FAILED", error: "The file is still there" };
    } catch (error) {
      return this.fail(error, "DELETE_FAILED");
    }
  }

  @rpcMethod({ paths: { path: "read" }, permission: "system-only", evidence: "result",
    risk: "local-write", everyday: true,
    description: "Make a GIF or WebM from a screen recording (MP4), saved next to it. A WebM holds the whole recording unless `maxSeconds` is given. GIFs are for short clips: the first `maxSeconds` (default 30), 15 fps, at most 960 px wide.",
    intents: ["make a gif of the recording", "save the recording as gif", "convert recording to webm"],
    example: { path: "/home/me/Videos/Screencasts/Screencast.mp4", format: "gif" },
    schema: z.object({
      path: z.string().min(2).max(4096),
      format: z.enum(["gif", "webm"]),
      maxSeconds: z.number().min(1).max(86400).optional(),
      width: z.number().int().min(160).max(3840).optional()
    }).strict()
  })
  async convertRecording({ path: p, format, maxSeconds = format === "gif" ? 30 : null, width }) {
    try {
      const file = await this.file(p);
      const out = await freeSibling(file, format === "gif" ? "clip" : "web", `.${format}`);
      const temp = `${out}.${randomUUID()}.tmp.${format}`;
      const args = ["-hide_banner", "-loglevel", "error", "-y", "-i", file];
      if (format === "gif") {
        const w = width || 960;
        args.push("-t", String(maxSeconds), "-an", "-vf", `fps=15,scale='min(${w},iw)':-2:flags=lanczos,split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4`, "-loop", "0", temp);
      } else {
        if (width) args.push("-vf", `scale='min(${width},iw)':-2`);
        if (maxSeconds) args.push("-t", String(maxSeconds));
        args.push("-c:v", "libvpx-vp9", "-b:v", "0", "-crf", "34", "-deadline", "good", "-cpu-used", "4", "-row-mt", "1", "-c:a", "libopus", temp);
      }
      try {
        await runTool("ffmpeg", args, { timeoutMs: 600000 });
        const info = await stat(temp);
        if (!info.isFile() || info.size < 64) throw codeError("CONVERT_FAILED", "ffmpeg wrote no output");
        await rename(temp, out);
        return { success: true, filepath: out, bytes: info.size, format };
      } catch (error) {
        await unlink(temp).catch(() => {});
        throw error;
      }
    } catch (error) {
      return this.fail(error, "CONVERT_FAILED");
    }
  }

  @rpcMethod({ paths: { path: "read" }, permission: "system-only", evidence: "result",
    risk: "local-write", loses: { replace: true },
    description: "Trim a recording to the part between startSeconds and endSeconds (exact frames, re-encoded), saved as a new file next to it unless replace is true.",
    intents: ["trim the recording", "cut the first seconds of the video", "shorten the screencast"],
    example: { path: "/home/me/Videos/Screencasts/Screencast.mp4", startSeconds: 2, endSeconds: 20 },
    schema: z.object({
      path: z.string().min(2).max(4096),
      startSeconds: z.number().min(0).max(86400),
      endSeconds: z.number().min(0.1).max(86400),
      replace: z.boolean().default(false)
    }).strict()
  })
  async trimRecording({ path: p, startSeconds, endSeconds, replace = false }) {
    if (endSeconds <= startSeconds) return { success: false, code: "INVALID_RANGE", error: "The end must be after the start" };
    try {
      const file = await this.file(p);
      const ext = path.extname(file) || ".mp4";
      const out = replace ? file : await freeSibling(file, "trimmed", ext);
      const temp = `${out}.${randomUUID()}.tmp${ext}`;
      const video = ext === ".webm" ? ["-c:v", "libvpx-vp9", "-b:v", "0", "-crf", "32", "-row-mt", "1"] : ["-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p", "-movflags", "+faststart"];
      const audio = ext === ".webm" ? ["-c:a", "libopus"] : ["-c:a", "aac", "-b:a", "160k"];
      try {
        await runTool("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-ss", String(startSeconds), "-to", String(endSeconds), "-i", file, ...video, ...audio, temp], { timeoutMs: 600000 });
        const verified = ext === ".mp4" ? await verifyMp4File(temp) : { bytes: (await stat(temp)).size };
        await rename(temp, out);
        return { success: true, filepath: out, bytes: verified.bytes, durationSeconds: Math.round((verified.durationSeconds || endSeconds - startSeconds) * 1000) / 1000 };
      } catch (error) {
        await unlink(temp).catch(() => {});
        throw error;
      }
    } catch (error) {
      return this.fail(error, "TRIM_FAILED");
    }
  }
}
