import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";

const run = promisify(execFile);
const boxId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/** The portal application ID of one Box (box_camera.py names its scope after it). */
export function boxAppId(id) {
  if (!boxId.test(String(id))) throw new Error("Invalid Box id");
  return "org.appmage.Box.b" + String(id).replaceAll("-", "");
}

/**
 * The desktop portal accepts a host application's ID from its systemd scope
 * only when a desktop file of that ID exists in the portal's own data
 * directories; otherwise the ID is empty and a Box would share the empty
 * ID's camera permission instead of its own. Each Box therefore has a hidden
 * desktop file in the user manager's XDG_DATA_HOME, which can differ from
 * this service's.
 */
export class BoxAppIdentity {
  constructor({ environment, uid = process.getuid(), runProgram = run } = {}) {
    this.environment = environment || (async () => {
      // The session this process belongs to: a test has another one than the person at the computer.
      const runtime = process.env.XDG_RUNTIME_DIR || `/run/user/${uid}`;
      const { stdout } = await runProgram("/usr/bin/systemctl", ["--user", "show-environment"], {
        timeout: 15_000, env: { XDG_RUNTIME_DIR: runtime, DBUS_SESSION_BUS_ADDRESS: `unix:path=${runtime}/bus` }
      });
      return Object.fromEntries(stdout.split("\n").filter(line => line.includes("=")).map(line => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
    });
  }

  async directory() {
    const env = await this.environment();
    const data = env.XDG_DATA_HOME || (env.HOME && path.join(env.HOME, ".local/share"));
    if (!data || !path.isAbsolute(data)) throw new Error("The user manager has no data directory");
    return path.join(data, "applications");
  }

  async file(id) {
    return path.join(await this.directory(), boxAppId(id) + ".desktop");
  }

  async ensure(box) {
    const file = await this.file(box.id);
    // No Exec a person could run, never listed; the name is only for portal dialogs.
    const content = ["[Desktop Entry]", "Type=Application", `Name=${String(box.name || "Box").replace(/[\r\n]/gu, " ")} (Box)`,
      "Exec=/usr/bin/false", "NoDisplay=true", "X-AppMage-Box=" + box.id, ""].join("\n");
    if (await readFile(file, "utf8").catch(() => null) === content) return file;
    await mkdir(path.dirname(file), { recursive: true });
    const temporary = file + ".tmp";
    await writeFile(temporary, content);
    await chmod(temporary, 0o644); // An ordinary desktop file; this service's umask is 0077.
    await rename(temporary, file);
    return file;
  }

  async remove(id) {
    await rm(await this.file(id), { force: true });
  }
}
