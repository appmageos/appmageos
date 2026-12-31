import { accessMounts, windowsDocument } from "./BoxProject.js";
import { randomUUID } from "node:crypto";
import { access } from "node:fs/promises";
import path from "node:path";
import { busMount, runtimeName, sessionSocket } from "./LinuxBox.js";


const MiB = 1024 ** 2;
// Trusted producer output from just package-wine-runtime. Pin both the
// compressed archive and the imported OCI configuration independently.
export const wineArtifact = Object.freeze({
  name: "wine",
  recipe: "dc4afe7ceb1f88d45fc305c6a2512a4089985a074d689e7553f19b13123f1465",
  imageId: "e487574bfeaf44d6cfe25836a94bc760cf579f2361481c47b0f2f7aa2f927849",
  size: 796453376,
  sha256: "95b137381a28d6a988ce56228f4037cf7f8d8c72f205d56b9a8800a74f981f53"
});
const image = "localhost/appmage-wine:" + wineArtifact.recipe;
export const wineProfile = Object.freeze({ disk: 6144 * MiB });

export function winePrefix(id) {
  runtimeName(id);
  return "/home/box/prefixes/" + id;
}

export function wineExecutable(record) {
  const relative = String(record.executablePath || "").replaceAll("\\", "/").replace(/^userdir\//, "users/box/");
  if (!/\.exe$/i.test(relative) || /[:\0\r\n]/.test(relative) || relative.split("/").some(p => !p || p === ".." || p === ".")) {
    throw new Error("Unsupported Windows executable path");
  }
  return relative;
}

// Wine's per-user folders that correspond to a shared home folder of the same name.
export const wineUserFolders = Object.freeze(["Documents", "Downloads", "Music", "Pictures", "Videos"]);
const mapUserFoldersScript = `
u="$1/drive_c/users/box"; shift
[ -d "$u" ] || exit 0
for name in ${wineUserFolders.join(" ")}; do
  t="$u/$name"; want=""
  for pair in "$@"; do [ "\${pair%%=*}" = "$name" ] && want="\${pair#*=}"; done
  if [ -n "$want" ]; then
    if [ -L "$t" ] || [ ! -e "$t" ] || rmdir "$t" 2>/dev/null; then ln -sfnT "$want" "$t"; else echo "kept:$name"; fi
  elif [ -L "$t" ]; then
    case "$(readlink "$t")" in /files/*) rm -f "$t" && mkdir "$t";; esac
  fi
done`;

export class WineBox {
  settings(box) { return { icon: "windows", folderRoot: "F:", sections: ["network", "box-media", "wine-drives", "managed-project"] }; }

  constructor(manager) {
    this.manager = manager;
    this.engine = manager.runtime;
    this.image = image;
  }

  async preflight(options = {}) {
    await (await this.manager.machines.appServer.getService("AppCenterService")).assertDesktopBoxAllowed();
    return this.capacity(options, !await this.hasImage());
  }

  async capacity(options, firstUse) {
    const { paths: storage } = await this.engine.resourcePlan(wineProfile, firstUse, options.homeBytes);
    const capacity = await this.manager.preflightDesktop("wine", { ...options, storage, firstUse });
    return { ...capacity, runtimeBytes: firstUse ? wineArtifact.size : 0 };
  }

  async hasImage() {
    try {
      await this.engine.run(["image", "exists", wineArtifact.imageId]);
      return true;
    } catch (error) {
      if (error.code === 1) return false;
      throw error;
    }
  }

  async prepare(operationId) {
    if (!await this.hasImage()) {
      const runner = await this.manager.machines.appServer.getService("TaskRunnerService");
      await runner.withRuntimeArchive(operationId, wineArtifact, this.engine.scratch,
        archive => this.engine.run(["load", "--quiet", "--input", archive]));
    }
    const { stdout } = await this.engine.run(["image", "inspect", wineArtifact.imageId]);
    const [runner] = JSON.parse(stdout);
    if (runner?.Id !== wineArtifact.imageId || runner.Architecture !== "amd64" || runner.Os !== "linux" ||
        runner.Labels?.["io.appmage.recipe"] !== wineArtifact.recipe) {
      throw new Error("Wine image identity mismatch");
    }
    return runner.Id;
  }

  async create(box, { reuseHome = false, prepared } = {}) {
    const socket = await sessionSocket(this.manager.machines.appServer);
    const runner = prepared || await this.prepare();
    const home = await this.engine.homeVolume(box, reuseHome ? "verify" : "create");
    await this.engine.run(["create", "--init", "--name", runtimeName(box.id), "--pull=never",
      "--label", "io.appmage.box=" + box.id, "--label", "io.appmage.component=" + box.id,
      "--userns=keep-id:uid=1000,gid=1000", "--user", "1000:1000", "--http-proxy=false",
      "--cap-drop=all", "--security-opt=no-new-privileges", "--pids-limit=512", "--memory=3g",
      "--read-only", "--volume", home + ":/home/box", ...this.engine.networkArgs(box), ...accessMounts(box), ...await busMount(box), "--volume", socket + ":/tmp/appmage-wayland:ro", runner]);
    if (!await this.engine.inspect({ ...box, checkNetwork: true })) throw new Error("Wine Box creation not confirmed");
  }

  async start(box) {
    await (await this.manager.machines.appServer.getService("AppCenterService")).assertDesktopBoxAllowed();
    const current = await this.engine.inspect({ ...box, checkNetwork: true, checkDisplay: true });
    if (!current) throw new Error("Wine Box is missing");
    // An existing container needs the Wine startup budget, without an image import.
    return this.engine.startContainer(box, current, () => this.capacity({}, false));
  }

  stop(box, remove) { return this.engine.stop(box, remove); }

  async execute(box, prefix, args, gui = false) {
    return this.engine.run(["exec", ...(gui ? ["--detach", ...await this.manager.launchPreferences(box)] : []),
      "--env", "WINEPREFIX=" + prefix, "--env", "WINEDEBUG=-all",
      ...(args[0] === "wineboot" ? ["--env", "WINEDLLOVERRIDES=mscoree,mshtml="] : []),
      "--env", "WAYLAND_DISPLAY=" + (gui ? "/tmp/appmage-wayland" : ""),
      box.container, ...args]);
  }

  async verify(box, prefix, app) {
    const relative = wineExecutable(app);
    try { await this.execute(box, prefix, ["test", "-f", prefix + "/drive_c/" + relative]); }
    catch { throw new Error("The curated executable for " + app.id + " is missing"); }
    return relative;
  }

  async prefixChange(box, app, previous, stage, publish, { requiredVersion, prepare } = {}) {
    const prior = previous && winePrefix(previous.installationId);
    const installationId = randomUUID();
    const prefix = winePrefix(installationId);
    const run = args => this.execute(box, prefix, args);
    if (prior) {
      await this.waitIdle(box, prior);
      await this.assertCurrent(box, previous);
      await this.engine.preflight(wineProfile, false, await this.prefixBytes(box, prior));
    }
    return this.manager.changeApp(box, { id: app.id, previous: previous?.installationId, next: installationId }, async () => {
      await prepare?.(run, installationId);
      await run(["mkdir", "-p", "/home/box/prefixes"]);
      await run(["mkdir", "-m", "700", prefix]);
      if (prior) {
        await run(["cp", "-a", "--reflink=auto", "--", prior + "/.", prefix]);
      } else {
        await run(["wineboot", "-u"]);
        await run(["wineserver", "-w"]);
        await run(["test", "-d", prefix + "/drive_c"]);
        await run(["rm", "-f", prefix + "/dosdevices/z:", prefix + "/dosdevices/h:"]);
      }
      await this.mapDrives(box, prefix);
      await stage(run, prefix, installationId);
      const runner = (await run(["wine", "--version"])).stdout.trim();
      // winecfg writes its version to stderr in headless sessions. Never expose diagnostic text.
      const { stdout, stderr } = await run(["winecfg", "-v"]);
      const windowsVersion = [stdout, stderr].flatMap(text => (text || "").trim().split(/\r?\n/))
        .find(line => /^win[a-z0-9]{1,12}$/.test(line));
      await run(["wineserver", "-w"]);
      if (requiredVersion && windowsVersion !== requiredVersion) throw new Error("Windows version change failed");
      await this.verify(box, prefix, app);
      return { boxId: box.id, installationId, runner, windowsVersion, prefixBytes: await this.prefixBytes(box, prefix) };
    }, publish);
  }

  async prefixBytes(box, prefix) {
    const { stdout } = await this.execute(box, prefix, ["du", "-sb", "--", prefix]);
    const bytes = Number(stdout.split(/\s+/)[0]);
    if (!Number.isSafeInteger(bytes) || bytes <= 0) throw new Error("Invalid prefix size");
    return bytes;
  }

  async assertCurrent(box, record) {
    const center = await this.manager.machines.appServer.getService("AppCenterService");
    const current = this.published(await center.readState(), record.id);
    if (current?.boxId !== box.id || current?.generation !== record.installationId) throw new Error("Wine installation changed");
  }

  async configureApp(box, installationId, windowsVersion) {
    if (!["win7", "win10", "win11"].includes(windowsVersion)) throw new Error("Unsupported Windows version");
    const center = await this.manager.machines.appServer.getService("AppCenterService");
    const state = await center.readState();
    const app = Object.values(state.windowsApps || {}).find(item => item.boxId === box.id && item.installationId === installationId);
    if (!app) throw new Error("Wine installation changed");
    await this.prefixChange(box, app, app, async run => {
      await run(["winecfg", "-v", windowsVersion]);
    }, async target => {
      state.windowsApps[app.id] = { ...app, ...target };
      await center.writeState(state, "windowsApps", app.id);
    }, { requiredVersion: windowsVersion });
    return { id: box.id, installationId: state.windowsApps[app.id].installationId, windowsVersion };
  }

  async install(box, app, archive, args, previous, publish) {
    if (previous && (previous.boxId !== box.id || previous.id !== app.id)) throw new Error("Wine installation changed");
    if (!["install_msi", "install_exe"].includes(app.installAction)) throw new Error("Unsupported Windows installer");
    wineExecutable(app);
    if (!/^[a-f0-9]{64}$/.test(app.sha256)) throw new Error("Missing installer checksum");
    await access(archive);
    const msi = app.installAction === "install_msi";
    let source;
    const prepare = async (run, installationId) => {
      source = "/tmp/appmage-" + installationId + (msi ? ".msi" : ".exe");
      await this.engine.run(["cp", archive, box.container + ":" + source]);
      const { stdout } = await run(["sha256sum", source]);
      if (stdout.split(" ")[0] !== app.sha256) throw new Error("Windows installer integrity mismatch");
    };
    return this.prefixChange(box, app, previous, async (run, prefix) => {
      for (const verb of app.winetricksVerbs || []) {
        if (!previous?.winetricksVerbs?.includes(verb)) await run(["winetricks", "--unattended", "--force", verb]);
      }
      const dest = prefix + "/drive_c/appmage-" + path.basename(source);
      await run(["cp", source, dest]);
      try {
        const installer = "C:\\" + path.basename(dest);
        await run(["wine", ...(msi ? ["msiexec", "/i"] : []), installer, ...args]);
        await run(["wineserver", "-w"]);
      } finally { await run(["rm", "-f", dest]); }
      await run(["rm", "-f", source]);
    }, publish, { prepare });
  }

  published(state, id) {
    const record = state.windowsApps?.[id];
    return record && { boxId: record.boxId, generation: record.installationId };
  }

  async waitIdle(box, prefix) {
    // Never terminate an open document to apply an update. Refuse a busy prefix.
    try { await this.execute(box, prefix, ["timeout", "5", "wineserver", "-w"]); }
    catch (error) {
      if (error.code === 124) throw Object.assign(new Error("Close the Windows application before changing it"), { code: "APP_IN_USE" });
      throw error;
    }
  }

  async remove(box, record, unpublish) {
    const prefix = winePrefix(record.installationId);
    await this.waitIdle(box, prefix);
    await this.assertCurrent(box, record);
    return this.manager.changeApp(box, { id: record.id, previous: record.installationId }, null, unpublish);
  }

  async discard(box, generation) {
    const prefix = winePrefix(generation);
    const source = "/tmp/appmage-" + generation;
    await this.execute(box, prefix, ["rm", "-f", "--", source + ".exe", source + ".msi"]);
    try { await this.execute(box, prefix, ["test", "-d", prefix]); }
    catch (error) {
      if (error.code === 1) return;
      throw error;
    }
    await this.drainAndRemove(box, prefix);
  }

  async drainAndRemove(box, prefix) {
    await this.execute(box, prefix, ["wineserver", "-k"]).catch(error => {
      if (error.code !== 1) throw error;
    });
    await this.execute(box, prefix, ["wineserver", "-w"]);
    await this.execute(box, prefix, ["rm", "-rf", "--", prefix]);
  }

  async mapDrives(box, prefix) {
    const files = prefix + "/dosdevices/f:";
    await this.execute(box, prefix, box.shares?.length ? ["ln", "-sfnT", "/files", files] : ["rm", "-f", files]);
    const drive = prefix + "/dosdevices/p:";
    await this.execute(box, prefix, box.grant ? ["ln", "-sfnT", "/project", drive] : ["rm", "-f", drive]);
    await this.mapUserFolders(box, prefix);
  }

  // A Windows program saving to Documents (or Downloads, Pictures, Music,
  // Videos) writes into the person's real home folder, which is encrypted with
  // the home, instead of the Box volume. Only granted folders are linked; a
  // revoked grant gets an empty folder back. A folder that already holds files
  // is never replaced; its files stay in the Box.
  async mapUserFolders(box, prefix) {
    const granted = new Set((box.shares || []).map(share => share.id));
    const pairs = wineUserFolders.filter(name => granted.has(name)).map(name => name + "=/files/" + name);
    const stdout = (await this.execute(box, prefix, ["sh", "-c", mapUserFoldersScript, "sh", prefix, ...pairs]))?.stdout;
    const kept = (stdout || "").split("\n").filter(line => line.startsWith("kept:")).map(line => line.slice(5));
    if (kept.length) this.manager.log?.info?.("Wine folders with existing files stay in the Box", { box: box.id, folders: kept });
    return kept;
  }

  async launch(box, record, args, filePath) {
    if (filePath) args = [...args, await windowsDocument(box.grant, filePath)];
    const prefix = winePrefix(record.installationId);
    const relative = await this.verify(box, prefix, record);
    await this.mapDrives(box, prefix);
    await this.execute(box, prefix, ["wine", "C:\\" + relative.replaceAll("/", "\\"), ...args], true);
  }
}
