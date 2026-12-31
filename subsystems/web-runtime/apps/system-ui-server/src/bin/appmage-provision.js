#!/usr/bin/env bun
// appmage-provisioning.service (root, oneshot, before the greeter): apply a machine's provisioning
// plan once, at first boot. Generic: a machine made with a provisioning reference in its metadata
// joins its account, gets its profile and has its user signed in. See MachineProvisioning.js.
import http from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { access, chown, mkdir, readFile, rm, writeFile, rename } from "node:fs/promises";
import { Logger } from "../../../user-session-server/src/runtime-kit/index.js";
import OSSupernet from "../server/services/OSSupernet.js";
import { MachineProvisioning, devIncusMetadata } from "../server/services/provisioning/MachineProvisioning.js";

const execFileAsync = promisify(execFile);
const ROOTCTL = "/usr/lib/appmage/appmage-rootctl";
const GREETD_CONFIG = "/etc/greetd/config.toml";
const log = Logger.getLogger("os-core", "MachineProvisioning");

const exists = (p) => access(p).then(() => true, () => false);

/** A GET over the guest API's unix socket (devIncus speaks plain HTTP on it). */
function unixGet(socketPath, path) {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath, path, method: "GET", timeout: 10_000 }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { body += c; if (body.length > 65_536) req.destroy(new Error("too large")); });
      res.on("end", () => resolve({ status: res.statusCode, body }));
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end();
  });
}

/** The OS user who will use the machine: the plan's, else the one the greeter signs in on its own. */
async function targetUser(wanted) {
  let name = wanted;
  if (!name) {
    const toml = await readFile(GREETD_CONFIG, "utf8").catch(() => "");
    name = /\[initial_session\][^[]*?\buser\s*=\s*"([^"]+)"/su.exec(toml)?.[1] || null;
  }
  if (!name) return null;
  try {
    const { stdout } = await execFileAsync("getent", ["passwd", name], { timeout: 5_000 });
    const [user, , uid, gid] = stdout.trim().split(":");
    return { name: user, uid: Number(uid), gid: Number(gid) };
  } catch {
    return null;
  }
}

const files = {
  exists,
  readText: (p) => readFile(p, "utf8"),
  async mkdir(p, { mode, uid, gid = uid }) {
    await mkdir(p, { recursive: true, mode });
    await chown(p, uid, gid);
  },
  async write(p, text, { mode, uid, gid = uid }) {
    const tmp = `${p}.tmp-${process.pid}`;
    await writeFile(tmp, text, { mode });
    await chown(tmp, uid, gid);
    await rename(tmp, p);
  },
  remove: (p) => rm(p, { force: true }),
};

const portal = Object.create(OSSupernet.prototype);
portal.log = log;

const provisioning = new MachineProvisioning({
  metadata: devIncusMetadata({ request: unixGet, exists }),
  portal,
  rootctl: async (args) => (await execFileAsync(ROOTCTL, args, { timeout: 60_000 })).stdout,
  fetch: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(30_000) }),
  users: { target: targetUser },
  files,
  // systemd writes it at its start, in a container only: there the account is locked (appmage-container-init).
  passwordless: () => exists("/run/systemd/container"),
  log,
});

try {
  const out = await provisioning.run();
  log.info(`provisioning: ${out.status}`);
} catch (err) {
  // A stable code only: the message could carry what the portal answered.
  log.error(`provisioning: failed (${err?.code || "PROVISIONING_FAILED"})`);
  process.exitCode = 1;
}
