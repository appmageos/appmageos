// Only the kernel's test cameras (moving test pictures) and a muted microphone, for the requests to the Assistant: the
// computer's own camera is out of reach meanwhile, so nobody can be photographed. What was taken is removed at the end.
import { execFile } from "node:child_process";
import { readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { LiveApp } from "./live-app.mjs";
import { hold } from "./stand-in.mjs";

const exec = promisify(execFile);
const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Camera", name: "Camera" });
const dirs = await app.rpc("FileManagerRpc.getUserDirectories");
const { uid, gid } = await stat(dirs.home), trash = path.join(dirs.home, ".local/share/Trash");
const folders = [path.join(dirs.pictures, "Camera"), path.join(dirs.videos, "Camera"), path.join(trash, "files"), path.join(trash, "info")];
const files = async (folder) => (await readdir(folder).catch(() => [])).map((name) => path.join(folder, name));
const sound = async (...args) => (await exec("setpriv", ["--reuid", String(uid), "--regid", String(gid), "--clear-groups", "env", `XDG_RUNTIME_DIR=/run/user/${uid}`, "wpctl", ...args])).stdout;
const loaded = async (name) => (await exec("lsmod")).stdout.split("\n").some((line) => line.startsWith(`${name} `));
const without = (name) => app.until(() => exec("modprobe", ["-r", name]).then(() => true, () => false), `${name} is in use`);
try {
  const before = new Set((await Promise.all(folders.map(files))).flat());
  // In the Trash only what came from the two Camera folders.
  app.cleanup(async () => {
    const [pictures, videos, , infos] = await Promise.all(folders.map(files));
    for (const file of [...pictures, ...videos]) if (!before.has(file)) await rm(file, { force: true });
    for (const info of infos) if (!before.has(info) && decodeURIComponent(await readFile(info, "utf8")).match(/^Path=.*\/Camera\/[^/]+$/mu)) {
      await rm(path.join(folders[2], path.basename(info, ".trashinfo")), { force: true }); await rm(info, { force: true });
    }
  });
  if (!/MUTED/u.test(await sound("get-volume", "@DEFAULT_AUDIO_SOURCE@"))) {
    app.cleanup(() => sound("set-mute", "@DEFAULT_AUDIO_SOURCE@", "0"));
    await sound("set-mute", "@DEFAULT_AUDIO_SOURCE@", "1");
  }
  if (await loaded("uvcvideo")) {
    app.cleanup(() => exec("modprobe", ["uvcvideo"]));
    // The sound service keeps the camera's control device open; it lets go once the camera is unplugged from its driver.
    const driver = "/sys/bus/usb/drivers/uvcvideo";
    for (const one of await readdir(driver)) if (/^\d+-[\d.]+:\d+\.\d+$/u.test(one)) await writeFile(`${driver}/unbind`, one).catch(() => {});
    await without("uvcvideo");
  }
  app.cleanup(() => without("vivid"));
  await exec("modprobe", ["vivid", "n_devs=2", "node_types=0x1,0x1"]);
  await hold();
} finally { await app.finish(); }
