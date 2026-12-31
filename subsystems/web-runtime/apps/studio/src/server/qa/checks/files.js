// Every file the video plays is there and can be read: a clip whose file is gone, empty or damaged would stop the render
// half way, or leave a hole in the video. Each file is looked at once per content (path, size, change time).
import { stat } from "node:fs/promises";
import path from "node:path";
import { assetIndex, finding, sceneAt } from "../common.js";

const readable = new Set(); // files already read well in this process

/** null when it can be read, else "file-missing" or "file-unreadable". */
async function trouble(file, { run, signal }) {
  let s;
  try { s = await stat(file); } catch { return "file-missing"; }
  if (!s.isFile() || !s.size) return "file-unreadable";
  if (!run || /\.svgz?$/i.test(file)) return null;
  const seen = `${file}:${s.size}:${s.mtimeMs}`;
  if (readable.has(seen)) return null;
  let r;
  try { r = await run("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type", "-of", "csv=p=0", file], { signal }); } catch { return null; } // no ffprobe here: the render itself will tell
  if (signal?.aborted) return null;
  if (r.code !== 0 || !/video|audio/.test(r.stdout)) return "file-unreadable";
  if (readable.size > 5000) readable.clear();
  readable.add(seen);
  return null;
}

export const files = {
  id: "files",
  title: "Every file is there and can be read",
  async run({ plan, state, mediaFile, run, signal }) {
    if (!mediaFile) return { skipped: "the video's files are not on this machine" };
    const { byMedia } = assetIndex(state);
    const used = new Map();
    for (const c of [...(plan.layers ?? []).filter(l => l.type === "media"), ...(plan.audio ?? [])]) if (c.media && !(used.get(c.media)?.at <= c.at)) used.set(c.media, c);
    const list = [...used], found = [];
    await Promise.all(Array.from({ length: 4 }, async () => {
      for (let next = list.shift(); next; next = list.shift()) {
        const [media, clip] = next;
        const code = await trouble(mediaFile(media), { run, signal });
        if (!code) continue;
        const name = byMedia.get(media)?.facts?.sourceName ?? path.basename(media);
        found.push(finding("fail", `${code === "file-missing" ? "a file is missing" : "a file can't be read"}: ${name}`, { at: clip.at, clip: clip.clipId, scene: sceneAt(plan, clip.at), code, data: { file: name } }));
      }
    }));
    return { findings: found, meta: { files: used.size } };
  },
};
