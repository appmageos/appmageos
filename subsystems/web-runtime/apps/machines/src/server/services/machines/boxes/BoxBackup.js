import { createServer } from "node:net";
import { constants } from "node:fs";
import { spawn } from "node:child_process";
import { access, chmod, lstat, mkdir, realpath, unlink } from "node:fs/promises";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { runtimeName } from "./LinuxBox.js";

// Private session endpoint for the storage worker. No caller-selected path,
// Podman flags, credentials, extraction, or guest startup on this channel.
export async function serveBoxBackups(manager, directory) {
  const folder = directory + "/box-backup";
  const path = folder + "/home.sock";
  await mkdir(folder, { mode: 0o700, recursive: true });
  await chmod(folder, 0o700);
  await unlink(path).catch(error => { if (error.code !== "ENOENT") throw error; });
  const clients = new Set();
  const server = createServer(socket => {
    clients.add(socket);
    socket.on("error", () => socket.destroy());
    socket.on("close", () => clients.delete(socket));
    socket.setTimeout(30000, () => socket.destroy());
    let request = "";
    socket.on("data", chunk => {
      request += chunk.toString("utf8");
      if (request.length < 37) return;
      if (request.length !== 37 || !request.endsWith("\n")) return socket.destroy();
      socket.pause();
      const id = request.slice(0, -1);
      sendHome(manager, id, socket).catch(error => {
        manager.machines.log.warn("Box home export failed", { code: error.code, message: error.message });
        socket.destroy();
      });
    });
  });
  server.maxConnections = 2;
  server.listen(path);
  await once(server, "listening");
  server.unref();
  return () => {
    for (const client of clients) client.destroy();
    server.close();
  };
}

async function sendHome(manager, id, socket) {
  runtimeName(id);
  await manager.exclusive(id, async () => {
    if (socket.destroyed) return;
    const record = await manager.find(id);
    if (record?.id !== id || !manager.supportsHomeExport(record.box.profile)) throw new Error("Box unavailable");
    if (record.box.pending || record.box.appChange) return socket.end("busy\n");
    const runtime = manager.runtime;
    const current = await runtime.inspect(record);
    if (!current || current.running !== false) return socket.end("busy\n");
    const volume = await runtime.homeVolume(record, "verify");
    if (socket.destroyed) return;
    const child = runtime.exportVolume(volume);
    const finished = once(child, "close");
    finished.catch(() => {});
    const hash = createHash("sha256");
    try {
      socket.write("home-v1 " + record.box.profile + "\n");
      await pipeline(child.stdout, async function* (source) {
        for await (const chunk of source) {
          hash.update(chunk);
          yield chunk;
        }
        const [code] = await finished;
        if (code !== 0) throw new Error("Box home export failed with status " + code);
        // A truncated stream must never look like a successful backup.
        yield hash.digest();
      }, socket);
    } finally {
      if (child.exitCode == null) child.kill();
      await finished.catch(() => {});
    }
  });
}

// Treat a clean scanner verdict as permission to read a specific archive,
// never as permission to extract arbitrary tar entries on the host.
const recoveryRoot = "/var/lib/appmage/storage/box-recovery";
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

function approvedHomes(job) {
  if (job?.type !== "storage.backup.restore-stage" || job.status !== "completed" ||
      job.metadata?.securityState !== "clean" || !uuid.test(job.id)) return [];
  return (job.metadata.boxHomes || []).map(home => ({
    ...home, key: job.id + "/" + home.boxId, restoredAt: job.metadata.securityScannedAt
  }));
}

export class BoxRecovery {
  constructor(manager, root = recoveryRoot, owner = 0) {
    this.manager = manager;
    this.root = root + "/" + process.getuid();
    this.owner = owner;
  }

  async file(home) {
    if (!uuid.test(home.boxId) || !this.manager.supportsHomeExport(home.profile)) throw new Error("Invalid Box archive");
    const path = this.root + "/" + home.key.split("/")[0] + "/" + home.profile + "." + home.boxId + ".tar";
    const info = await lstat(path);
    if (!info.isFile() || info.uid !== this.owner || (info.mode & 0o022) || info.size !== home.size ||
        info.size < 1024 || await realpath(path) !== path) throw new Error("Invalid Box recovery file");
    await access(path, constants.R_OK);
    return path;
  }

  async list() {
    const jobs = await this.manager.machines.appServer.getService("RootJobService");
    const homes = (await jobs.listTasks({ strict: true, restoresOnly: true })).flatMap(approvedHomes);
    const available = [];
    for (const home of homes) {
      try { await this.file(home); }
      catch { continue; }
      available.push({ key: home.key, profile: home.profile, size: home.size, restoredAt: home.restoredAt });
    }
    return available;
  }

  async resolve(key, profile) {
    const [id, box] = key.split("/");
    if (!uuid.test(id) || !uuid.test(box) || key !== id + "/" + box) throw new Error("Invalid Box recovery reference");
    const jobs = await this.manager.machines.appServer.getService("RootJobService");
    const home = approvedHomes(await jobs.getTask(id, { strict: true })).find(item => item.key === key);
    if (!home || home.profile !== profile || !/^[0-9a-f]{64}$/.test(home.sha256)) throw new Error("No matching scanned Box home");
    const path = await this.file(home);
    await validateArchive(path, home.sha256);
    return { path, size: home.size };
  }
}

const validateTar = String.raw`
import hashlib, pathlib, sys, tarfile
path, expected = sys.argv[1:]
with open(path, "rb") as stream:
    if hashlib.file_digest(stream, "sha256").hexdigest() != expected:
        raise ValueError("digest mismatch")
files = set()
links = set()
directories = set()
size = 0
with tarfile.open(path, mode="r:") as archive:
    for index, entry in enumerate(archive):
        name = pathlib.PurePosixPath(entry.name)
        if index >= 100000 or name.is_absolute() or ".." in name.parts or len(name.parts) > 128:
            raise ValueError("invalid path")
        if name in files or name in links or (name in directories and not entry.isdir()):
            raise ValueError("duplicate or redirected entry")
        for parent in name.parents:
            if parent in links or parent in files:
                raise ValueError("entry below link or file")
            directories.add(parent)
        if entry.issparse() or entry.size < 0 or entry.mode & 0o6000:
            raise ValueError("unsupported file")
        if entry.isfile():
            size += entry.size
            files.add(name)
        elif entry.isdir():
            directories.add(name)
        elif entry.issym() or (entry.islnk() and pathlib.PurePosixPath(entry.linkname) in files):
            links.add(name)
        else:
            raise ValueError("special file or invalid hardlink")
if size > pathlib.Path(path).stat().st_size:
    raise ValueError("invalid size")
`;
import { childEnvironment } from "@appmage/app-sdk/server";

async function validateArchive(path, digest) {
  await new Promise((resolve, reject) => {
    const child = spawn("/usr/bin/python3", ["-I", "-c", validateTar, path, digest], {
      env: childEnvironment(),
      timeout: 120000, stdio: "ignore"
    });
    child.once("error", reject);
    child.once("close", code => code === 0 ? resolve() : reject(new Error("Box archive failed integrity or file safety checks")));
  });
}
