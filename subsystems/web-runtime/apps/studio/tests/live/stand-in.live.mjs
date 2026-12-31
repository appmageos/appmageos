// One short video with a clip, for the requests to the Assistant. Only videos whose title begins with AppMageTest are removed.
import { execFile } from "node:child_process";
import { chown, lstat, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { LiveApp } from "./live-app.mjs";
import { hold } from "./stand-in.mjs";

const exec = promisify(execFile);
const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Studio", name: "Studio" });
const { home, videos } = await app.rpc("FileManagerRpc.getUserDirectories");
const { uid, gid } = await lstat(home), library = path.join(videos, "Studio"), trash = path.join(home, ".local/share/Trash");
const mine = (name) => name.toLowerCase().startsWith("appmagetest");
const videosHere = async () => (await readdir(library).catch(() => [])).filter(mine);
const make = async () => {
  if ((await videosHere()).some((name) => /^appmagetest-film/iu.test(name))) return;
  const folder = await mkdtemp(path.join(videos, "AppMageTest-")), film = path.join(folder, "sea.mp4");
  try {
    await exec("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc=s=640x360:d=4", "-f", "lavfi", "-i", "sine=d=4", "-pix_fmt", "yuv420p", "-shortest", film]);
    await chown(folder, uid, gid); await chown(film, uid, gid);
    await app.openFromLauncher();
    await app.assistant("studio.project.create", { title: "AppMageTest film" });
    await app.assistant("studio.media.add", { files: [film], place: true });
    await app.until(async () => { for (const name of await videosHere()) if ((await readFile(path.join(library, name, "timeline.json"), "utf8").catch(() => "")).includes('"asset"')) return true; return false; }, "The clip is not in the video", 60_000);
    await app.close();
  } finally { await rm(folder, { recursive: true, force: true }); }
};
app.cleanup(async () => {
  for (const name of await videosHere()) await rm(path.join(library, name), { recursive: true, force: true });
  for (const name of await readdir(path.join(trash, "files")).catch(() => [])) if (mine(name) && name.endsWith(".amstudio")) {
    await rm(path.join(trash, "files", name), { recursive: true, force: true }); await rm(path.join(trash, "info", `${name}.trashinfo`), { force: true });
  }
});
try { await make(); await hold({ video: make }); } finally { await app.finish(); }
