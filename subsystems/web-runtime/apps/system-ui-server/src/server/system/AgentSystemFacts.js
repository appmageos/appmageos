import os from "node:os";
import path from "node:path";
import { readFile } from "node:fs/promises";
import { environmentMedia } from "../helpers/availability.js";

function osReleaseValues(content) {
  const values = {};
  for (const line of content.split(/\r?\n/u)) {
    const match = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/u);
    if (!match) continue;
    let value = match[2].trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1).replace(/\\([\\"$`])/gu, "$1");
    values[match[1]] = value;
  }
  return values;
}

export function rootMountFromMountInfo(content) {
  const roots = [];
  for (const line of content.split("\n")) {
    const separator = line.indexOf(" - ");
    if (separator < 0) continue;
    const before = line.slice(0, separator).split(" ");
    if (before.length < 6 || before[4] !== "/") continue;
    const after = line.slice(separator + 3).split(" ");
    const options = new Set((before[5] || "").split(","));
    roots.push({ mountId: before[0], parentId: before[1],
      filesystem: after[0] || "unknown",
      readOnly: options.has("ro") ? true : options.has("rw") ? false : null
    });
  }
  const hiddenIds = new Set(roots.map(item => item.parentId));
  const visible = roots.filter(item => !hiddenIds.has(item.mountId));
  if (visible.length === 1) return { filesystem: visible[0].filesystem, readOnly: visible[0].readOnly };
  return { filesystem: "unknown", readOnly: null };
}

export async function readAgentSystemFacts(options = {}) {
  const releasePath = options.releasePath || "/etc/os-release";
  const mountInfoPath = options.mountInfoPath || "/proc/self/mountinfo";
  const environment = options.environment || process.env;
  const home = options.home || os.homedir();
  const [releaseContent, mountContent] = await Promise.all([
    readFile(releasePath, "utf8"),
    readFile(mountInfoPath, "utf8")
  ]);
  const release = osReleaseValues(releaseContent);
  const root = rootMountFromMountInfo(mountContent);
  // Live (the install drive), portable or installed, from the availability resolver's one
  // environment fact (platform-capabilities environment.media); "unknown" when it is not known.
  const provisioning = await environmentMedia({ ...(options.media ? { media: options.media } : {}), ...(options.snapshotPath ? { snapshotPath: options.snapshotPath } : {}) });
  const profile = root.filesystem === "erofs" && root.readOnly === true
    ? "immutable-erofs"
    : root.filesystem === "ext4" && root.readOnly === false
      ? "writable-development"
      : "not-detected";
  const xdgData = environment.XDG_DATA_HOME && path.isAbsolute(environment.XDG_DATA_HOME)
    ? environment.XDG_DATA_HOME : path.join(home, ".local", "share");
  return {
    schemaVersion: 1,
    identity: { id: release.ID || "unknown", version: release.VERSION_ID || null, buildId: release.BUILD_ID || null, appMageOS: release.ID === "appmageos" },
    observed: { root: { ...root, profile }, provisioning, uid: typeof process.getuid === "function" ? process.getuid() : null, userDataRoot: xdgData },
    platform: release.ID === "appmageos" ? {
      init: "systemd", display: "Wayland-only", hostPackageManager: "unsupported",
      immutableSystemRoot: "EROFS in production/live; writable ext4 only in development",
      optionalSubsystems: "systemd-sysext", privilegedMutation: "org.appmage.Root1 with polkit"
    } : null,
    discovery: {
      commands: "os-cfg commands --json", apps: "os-cfg contracts list apps --json",
      appContract: "os-cfg contracts app <appId> --json", rpc: "os-cfg contracts list rpc --json",
      operationalAvailability: "os-cfg rpc call PlatformRpc.getState '{}'",
      availability: "os-cfg rpc call AvailabilityRpc.list '{}'",
      actions: "os-cfg automate capabilities --json", experience: "os-cfg contracts search ExperienceRuntimeRpc --kind rpc --json",
      ui: "os-cfg ui surfaces --json",
      projects: "os-cfg projects context --json", docs: "os-cfg docs list --json"
    }
  };
}
