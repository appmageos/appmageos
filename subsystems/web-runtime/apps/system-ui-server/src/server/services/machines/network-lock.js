// One writer per isolated network across processes (cloud-try-compute-pool.md §9.4): the machine
// agent (ensure, bind-then-start) and Root1's helper (an administrator's isolate) both take an
// exclusive kernel flock on /run/appmage/machines/net-<name>.lock for the whole change. The lock is
// held by a small `flock` child that waits on its stdin, so it is released when the work ends or
// when the holder dies; nothing stale is ever left behind.
import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { IsolationError } from "./network-isolation.js";
import { childEnvironment } from "../../../../../user-session-server/src/runtime-kit/ChildEnvironment.js";
import { childInput } from "../../../../../user-session-server/src/runtime-kit/ChildInput.js";

export const NETWORK_LOCK_DIR = "/run/appmage/machines";
const NETWORK_NAME_RE = /^[a-z][a-z0-9-]{0,14}$/u;
const FLOCK = "/usr/bin/flock";

/** Run `fn` holding the network's lock (waits up to `timeoutMs`; throws LOCK_TIMEOUT). */
export async function withNetworkFileLock(network, fn, { dir = NETWORK_LOCK_DIR, timeoutMs = 120_000, flock = FLOCK } = {}) {
  if (!NETWORK_NAME_RE.test(String(network || ""))) throw new IsolationError(`"${network}" is not a valid network name.`, "NETWORK_INVALID");
  await mkdir(dir, { recursive: true, mode: 0o770 }).catch(() => {});
  const path = `${dir}/net-${network}.lock`;
  const holder = spawn(flock, ["-x", "-w", String(Math.max(1, Math.ceil(timeoutMs / 1000))), path, "sh", "-c", "echo locked; exec cat"], { env: childEnvironment(), stdio: ["pipe", "pipe", "ignore"] });
  const exited = new Promise((resolve) => holder.once("close", resolve));
  await new Promise((resolve, reject) => {
    let out = "";
    holder.stdout.on("data", (c) => { out += c; if (out.includes("locked")) resolve(); });
    holder.once("error", (err) => reject(new IsolationError(`The ${network} lock could not be taken: ${err.message}.`, "LOCK_FAILED")));
    exited.then((code) => reject(new IsolationError(`The ${network} lock was not free in time (flock exit ${code}).`, "LOCK_TIMEOUT")));
  });
  try {
    return await fn();
  } finally {
    childInput(holder).end();
    await exited;
  }
}
