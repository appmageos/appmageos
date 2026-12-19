#!/usr/bin/env bun
// Root1's typed helper for MachinesNetworkIsolate (org.appmage.machines.network, cloud-try-compute-pool.md
// §9.4): reads one validated policy request as JSON on stdin and creates or reconciles that isolated
// network through Incus's admin socket, holding the network's lock (network-lock.js). No other
// verb, no argv payload, no shell. Root1 has already
// authorized the administrator and validated the request; this re-validates through the compiler.
import os from "node:os";
import { Logger } from "../../../user-session-server/src/runtime-kit/index.js";
import { IncusProvider } from "../server/services/machines/providers/IncusProvider.js";
import { ensureIsolatedNetwork, hostAddressesFrom } from "../server/services/machines/network-isolation.js";
import { withNetworkFileLock, NETWORK_LOCK_DIR } from "../server/services/machines/network-lock.js";

const log = Logger.getLogger("os-core", "MachinesNetwork");
const FIELDS = new Set(["network", "acl", "site", "extraDeny", "turnPorts", "dnsUpstreams"]);

export async function run(verb, text, incus = new IncusProvider(), { lockDir = NETWORK_LOCK_DIR } = {}) {
  if (verb !== "ensure") throw new Error("Only 'ensure' is supported.");
  if (String(text).length > 32 * 1024) throw new Error("Request too large.");
  const req = JSON.parse(String(text));
  if (!req || typeof req !== "object" || Array.isArray(req) || Object.keys(req).some((k) => !FIELDS.has(k))) throw new Error("Unknown request fields.");
  // The same kernel lock the machine agent holds while it binds and starts a guest on this network.
  return withNetworkFileLock(req.network, () => ensureIsolatedNetwork(incus, { ...req, hostAddresses: hostAddressesFrom(os.networkInterfaces()) }), { dir: lockDir });
}

if (import.meta.main) {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  try {
    const result = await run(process.argv[2], Buffer.concat(chunks).toString("utf8"));
    log.info(`isolated network ${result.network} revision=${result.revision} acl=${result.changed.acl || "kept"} bridge=${result.changed.network || "kept"}`);
    process.stdout.write(`${JSON.stringify({ ok: true, ...result })}\n`);
  } catch (err) {
    log.error(`isolate failed: ${err.message}`);
    process.stdout.write(`${JSON.stringify({ ok: false, code: err.code || "FAILED", error: err.message })}\n`);
    process.exitCode = 1;
  }
}
