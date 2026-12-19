import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { readFile, readlink } from "node:fs/promises";
import { promisify } from "node:util";

const run = promisify(execFile);
const hosts = [
  ["com.appmage.shell.desktop", "appmage-desktop-shell.service"],
  ["org.appmage.Browser", "appmage-browser.service"]
];
const broker = ["org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus"];

async function call(...args) {
  const { stdout } = await run("/usr/bin/busctl", [
    "--address=unix:path=/run/user/" + process.getuid() + "/bus", "--auto-start=no", "--json=short", "call", ...args
  ], { timeout: 1800, maxBuffer: 65536 });
  return JSON.parse(stdout).data[0];
}

// Pin all queries to the unique bus connection. A process claiming a well-known
// name cannot vouch for a window unless it also belongs to that native service.
export async function nativeBrowserWindow(windowId, proof, query = call, link = readlink, read = readFile) {
  if (!/^[a-zA-Z0-9_.-]{1,128}$/.test(windowId) || typeof proof !== "string" || !/^[a-f0-9-]{36}$/.test(proof)) return null;
  const marker = "browser-" + createHash("sha256").update(windowId + ":" + proof).digest("hex");
  for (const [name, unit] of hosts) {
    try {
      const owner = await query(...broker, "GetNameOwner", "s", name);
      if (!/^:1\.\d+$/.test(owner)) continue;
      const pid = await query(...broker, "GetConnectionUnixProcessID", "s", owner);
      if (!Number.isSafeInteger(pid) || pid <= 0 || await link("/proc/" + pid + "/exe") !== "/usr/bin/shell") continue;
      const group = await read("/proc/" + pid + "/cgroup", "utf8");
      if (!group.trim().endsWith("/" + unit)) continue;
      const path = "/" + name.replaceAll(".", "/");
      const actions = await query(owner, path, "org.gtk.Actions", "List");
      if (Array.isArray(actions) && actions.includes(marker)) return { owner, marker, path };
    } catch { /* Missing, stopped or inaccessible hosts cannot attest a window. */ }
  }
  return null;
}

export async function stillOwnsBrowserWindow({ owner, marker, path }) {
  try {
    const actions = await call(owner, path, "org.gtk.Actions", "List");
    return Array.isArray(actions) && actions.includes(marker);
  } catch { return false; }
}
