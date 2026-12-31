import { constants } from "node:fs";
import { mkdir, open, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { linuxProfile, runtimeName, workerDownload } from "./LinuxBox.js";

// Only literal package names from the distribution. Never let an argument
// select a path, group, repository, architecture, glob or apt expression.
const namePattern = /^[a-z0-9][a-z0-9+._-]{0,126}[a-z0-9+._]$|^[a-z0-9]$/;
const versionPattern = /^[a-zA-Z0-9][a-zA-Z0-9.+_:~-]{0,191}$/;
const hostPackage = /^(?:linux(?:$|-(?:image|headers|firmware|modules|generic|lts|zen|hardened|lowlatency|oem|virtual)(?:-|$))|grub(?:2|-|$)|shim-signed$|initramfs-tools(?:-|$)|mkinitcpio(?:-|$)|systemd-boot(?:-|$)|dkms$|.*-dkms$|nvidia(?:$|-driver)|virtualbox-host-|.*-microcode$)/;
const hostService = /^(?:systemd|systemd-sysv|network-?manager|tailscale|netbird|tinc|docker|docker.io|containerd|openssh-server|snapd|ufw|firewalld)$/;

export function checkPackageName(name) {
  if (typeof name !== "string" || !namePattern.test(name) || name.includes("..")) throw new Error("Invalid package name");
  if (hostPackage.test(name) || hostService.test(name)) {
    throw new Error("This package requires host integration. Use a supported system service or a virtual machine.");
  }
}

function size(name, text) {
  const n = Number(text);
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error("The package source gives no valid size for " + name + ". Nothing was changed. Try again later.");
  return n;
}

// A package that only names others, such as Arch's `base`, installs 0 bytes.
function installedSize(name, text) { return String(text) === "0" ? 0 : size(name, text); }

function packageVersion(name, version) {
  if (!name || !version || !namePattern.test(name) || !versionPattern.test(version)) throw new Error("Invalid package metadata");
  return version;
}

// Passive update checks cannot start an installer or use a host package
// manager. Both the cached suggestion and the solver result use native order.
const compare = (a, b) => a === b ? 0 : a < b ? -1 : 1;

function debianPart(a, b) {
  // Debian Policy 5.6.12: tilde, end/digits, letters, then punctuation.
  const order = c => !c || /\d/.test(c) ? 0 : c === "~" ? -1 :
    c.charCodeAt(0) + (/[A-Za-z]/.test(c) ? 0 : 256);
  while (a || b) {
    if (order(a[0]) || order(b[0])) {
      const delta = order(a[0]) - order(b[0]);
      if (delta) return delta;
      a = a.slice(1);
      b = b.slice(1);
    } else {
      const left = /^\d*/.exec(a)[0];
      const right = /^\d*/.exec(b)[0];
      const delta = compare(BigInt(left), BigInt(right));
      if (delta) return delta;
      a = a.slice(left.length);
      b = b.slice(right.length);
    }
  }
  return 0;
}

function archPart(a, b) {
  // libalpm compares separator lengths, then numeric or alphabetic runs.
  // A directly attached letter suffix sorts before the unsuffixed release.
  const segment = /^([^A-Za-z0-9]*)([A-Za-z]+|\d+)?/;
  while (a && b) {
    const [left, prefix, x] = segment.exec(a);
    const [right, other, y] = segment.exec(b);
    a = a.slice(left.length);
    b = b.slice(right.length);
    if (!x || !y) {
      a = x || "";
      b = y || "";
      break;
    }
    if (prefix.length !== other.length) return prefix.length - other.length;
    const numeric = /^\d/.test(x);
    if (numeric !== /^\d/.test(y)) return numeric ? 1 : -1;
    const delta = numeric ? compare(BigInt(x), BigInt(y)) : compare(x, y);
    if (delta) return delta;
  }
  const end = tail => !tail ? 0 : /^[A-Za-z]/.test(tail) ? -1 : 1;
  return end(a) - end(b);
}

function versionParts(version) {
  if (typeof version !== "string" || !versionPattern.test(version)) return;
  const colon = version.indexOf(":");
  const epoch = colon < 0 ? "0" : version.slice(0, colon);
  const body = version.slice(colon + 1);
  if (!/^\d+$/.test(epoch) || !body) return;
  const split = body.lastIndexOf("-");
  if (split === 0 || split === body.length - 1) return;
  return [BigInt(epoch), split < 0 ? body : body.slice(0, split), split < 0 ? "" : body.slice(split + 1)];
}

export function isPackageUpgrade(profile, installed, candidate) {
  if (candidate === installed) return false;
  const a = versionParts(candidate), b = versionParts(installed);
  if (!a || !b) return false;
  if (!Object.hasOwn(adapters, profile)) return false;
  const { order, optionalRelease } = adapters[profile];
  const delta = compare(a[0], b[0]) || order(a[1], b[1]);
  if (delta) return delta > 0;
  if (optionalRelease && (!a[2] || !b[2])) return false;
  return order(a[2] || "0", b[2] || "0") > 0;
}

function lines(text) { return text.trim().split("\n").filter(Boolean); }

function packages(rows) {
  const installed = new Map();
  for (const row of rows) {
    const [name, version] = row.split(/\s+/);
    if (installed.has(name)) throw new Error("Ambiguous package architecture");
    installed.set(name, packageVersion(name, version));
  }
  return installed;
}

function candidate(name, version, repository, sha256, download, installed) {
  packageVersion(name, version);
  if (hostPackage.test(name)) throw new Error("Package transaction requires a host component: " + name);
  if (!/^[a-f0-9]{64}$/.test(sha256)) throw new Error("Missing package integrity metadata");
  return { name, version, repository, sha256, downloadBytes: size(name, download), installedBytes: installedSize(name, installed) };
}

const apt = {
  order: debianPart,
  async inventory(run) {
    const output = await run("dpkg-query", "-W", "-f=${db:Status-Status} ${Package} ${Version}\\n");
    return packages(lines(output).filter(line => line.startsWith("installed ")).map(line => line.slice(10)));
  },
  async refresh(run) {
    await run("apt-get", "-o", "APT::Update::Error-Mode=any", "update", "-qq");
  },
  args(operation, name) {
    return operation === "uninstall" ? ["purge", name] :
      ["--no-install-recommends", "--no-remove", ...(operation === "update" ? ["--only-upgrade"] : []), "install", name];
  },
  async solve(run, operation, name) {
    const output = lines(await run("apt-get", "-s", ...this.args(operation, name)));
    const removals = output.filter(line => /^(Remv|Purg) /.test(line));
    const installs = output.filter(line => line.startsWith("Inst "));
    if (operation === "uninstall") {
      if (removals.length !== 1 || removals[0].split(" ")[1] !== name || installs.length) {
        throw new Error("Removing this package would change other software");
      }
      return [];
    }
    if (removals.length) throw new Error("Unexpected package removals");
    const changes = installs.map(line => {
      const match = /^Inst (\S+)(?: \[[^\]]+\])? \((\S+) ([^)]+)\)/.exec(line);
      if (!match) throw new Error("Unrecognized APT transaction");
      const [, id, version, origin] = match;
      packageVersion(id, version);
      return { id, version, origin };
    });
    if (!changes.length) return [];
    const records = await run("apt-cache", "show", ...changes.map(item => item.id + "=" + item.version));
    const indexed = new Map();
    for (const record of records.trim().split(/\n\n+/)) {
      const fields = Object.fromEntries(Array.from(record.matchAll(/^([\w-]+): (.+)$/gm), m => [m[1], m[2]]));
      if (fields.SHA256) indexed.set(fields.Package + "=" + fields.Version, fields);
    }
    return changes.map(({ id, version, origin }) => {
      const record = indexed.get(id + "=" + version);
      if (!record || !["amd64", "all"].includes(record.Architecture)) throw new Error("Missing APT candidate");
      return candidate(id, version, origin, record.SHA256, record.Size, installedSize(id, record["Installed-Size"]) * 1024);
    });
  },
  cache: "/var/cache/apt/archives",
  download(run, operation, name) {
    return run("apt-get", "-qq", "-y", "--download-only", ...this.args(operation, name));
  },
  async apply(run, operation, name) {
    await run("apt-get", "-qq", "-y", "--no-download", "-o", "Dpkg::Use-Pty=0", ...this.args(operation, name));
    if ((await run("dpkg", "--audit")).trim()) throw new Error("Incomplete package configuration");
    await run("apt-get", "clean");
  },
  files: (run, name) => run("dpkg-query", "-L", name)
};

const pacman = {
  order: archPart, optionalRelease: true,
  async inventory(run) { return packages(lines(await run("pacman", "-Q"))); },
  async refresh(run) { await run("pacman", "-Sy", "--noconfirm"); },
  args(operation, name) {
    return operation === "uninstall" ? ["-R", "--noconfirm", name] : ["-Su", "--needed", "--noconfirm", name];
  },
  async solve(run, operation, name) {
    const rows = lines(await run("pacman", ...this.args(operation, name), "--print", "--print-format", "%n %v %s %r %h"));
    if (operation === "uninstall") {
      if (rows.length !== 1 || rows[0].split(" ")[0] !== name) throw new Error("Unexpected pacman removal");
      return [];
    }
    const changes = rows.map(line => {
      const [id, version, download, repo, digest] = line.split(" ");
      packageVersion(id, version);
      if (!["core", "extra"].includes(repo)) throw new Error("Unsupported package repository");
      return { id, version, download, repo, digest };
    });
    const sizes = new Map();
    for (const repo of new Set(changes.map(item => item.repo))) {
      const entries = changes.filter(item => item.repo === repo).map(item => item.id + "-" + item.version + "/desc");
      const raw = await run("bsdtar", "-xOf", "/var/lib/pacman/sync/" + repo + ".db", ...entries);
      for (const record of raw.split(/^%FILENAME%$/m).slice(1)) {
        const field = key => record.split("\n%" + key + "%\n")[1]?.split("\n")[0];
        sizes.set(field("SHA256SUM"), field("ISIZE"));
      }
    }
    return changes.map(item => candidate(item.id, item.version, item.repo, item.digest, item.download, sizes.get(item.digest)));
  },
  cache: "/var/cache/pacman/pkg",
  download(run, operation, name) {
    return run("pacman", ...this.args(operation, name), "--downloadonly");
  },
  async apply(run, operation, name) {
    await run("pacman", ...this.args(operation, name));
    await run("pacman", "-Dk");
    await run("pacman", "-Scc", "--noconfirm");
  },
  files: (run, name) => run("pacman", "-Qlq", name)
};

const adapters = { ubuntu: apt, arch: pacman };

// Desktop files are data, never shell input. Publish only a directly owned
// executable with no arguments, allowing an omitted optional file/URL.
export function desktopEntry(text, id, commands) {
  if (!/^[A-Za-z0-9][\w.+-]{0,127}$/.test(id)) return;
  const fields = new Map();
  const rows = text.split(/\r?\n/).filter(row => row && !row.startsWith("#"));
  if (rows.shift() !== "[Desktop Entry]") return;
  for (const row of rows) {
    if (row.startsWith("[")) break;
    const index = row.indexOf("=");
    if (index <= 0) continue;
    const key = row.slice(0, index).trim();
    if (fields.has(key)) return;
    fields.set(key, row.slice(index + 1).trim());
  }
  if (fields.get("Type") !== "Application" ||
    ["Hidden", "NoDisplay", "Terminal", "DBusActivatable"].some(key => fields.has(key) && fields.get(key) !== "false") ||
    ["OnlyShowIn", "NotShowIn", "Path"].some(key => fields.has(key))) return;
  const match = /^(?:\/usr\/bin\/)?([A-Za-z0-9][\w.+-]{0,127})(?: +%[fFuU])?$/.exec(fields.get("Exec") || "");
  if (!match || !commands.includes("/usr/bin/" + match[1])) return;
  const nativeIds = new Set([id, match[1]]);
  const wm = fields.get("StartupWMClass");
  if (wm && /^[A-Za-z0-9][\w.+-]{0,127}$/.test(wm)) nativeIds.add(wm);
  return { executable: "/usr/bin/" + match[1], nativeIds: [...nativeIds] };
}

const MOST_ENTRIES = 32;

// A package can carry more than one entry: the program, and its settings or helper programs. The
// launcher gets one, the program the package is named after; else the shortest name, which its
// helpers extend ("org.x.pad" before "org.x.pad-settings").
export async function inspectDesktop(run, files, commands, name) {
  const entries = files.filter(file => /^\/usr\/share\/applications\/[^/]+\.desktop$/.test(file));
  if (!entries.length) return {};
  const usable = [];
  for (const file of entries.sort().slice(0, MOST_ENTRIES)) {
    const id = path.basename(file, ".desktop");
    if (!/^[A-Za-z0-9][\w.+-]{0,127}$/.test(id)) continue;
    const text = await run("head", "-c", "65537", "--", file);
    const desktop = Buffer.byteLength(text) <= 65536 && desktopEntry(text, id, commands);
    if (desktop) usable.push({ id, desktop, named: desktop.executable === "/usr/bin/" + name || id === name || id.endsWith("." + name) });
  }
  const [main] = usable.sort((a, b) => b.named - a.named || a.id.length - b.id.length);
  if (!main) return { graphical: true };
  await run("test", "-x", main.desktop.executable);
  return { graphical: true, desktop: main.desktop };
}

async function fetchPackages(adapter, run, plan, report) {
  if (!plan.downloadBytes) return;
  return workerDownload(plan.downloadBytes, report, async () => {
    const sizes = await run("find", adapter.cache, "-type", "f", "!", "-name", "*.sig*", "!", "-name", "lock", "-printf", "%s\n");
    return lines(sizes).reduce((n, size) => n + Number(size), 0);
  }, async () => {
    await adapter.download(run, plan.operation, plan.name);
    return plan.downloadBytes;
  });
}

export async function packageTransaction(runtime, box, { name, operation, approved, report, signal }, budget, admit) {
  signal?.throwIfAborted();
  checkPackageName(name);
  runtimeName(box.id);
  const base = linuxProfile(box.profile);
  const adapter = adapters[box.profile];
  if (!["install", "update", "uninstall"].includes(operation)) throw new Error("Invalid package operation");
  const owned = Object.hasOwn(box.packages || {}, name) ? box.packages[name] : undefined;
  if (operation !== "install" && !owned) throw new Error("Only explicitly installed software can be changed");
  if ((approved !== undefined || !box.isDefault) && (await runtime.inspect(box))?.running) throw new Error("Stop the Box before package maintenance");
  return runtime.stagePackages(box, async worker => {
    const run = workerCommand(runtime, worker);
    const before = await adapter.inventory(run);
    if (operation === "install" && before.has(name)) throw new Error("Package is already present");
    if (owned && owned.version !== before.get(name)) throw new Error("Installed package changed");
    if (operation !== "uninstall") await adapter.refresh(run);
    const changes = await adapter.solve(run, operation, name);
    if (operation !== "uninstall" && !changes.some(item => item.name === name)) {
      throw new Error("No new version of the selected package");
    }
    for (const item of changes) {
      item.previous = before.get(item.name) || null;
      if (item.previous && !isPackageUpgrade(box.profile, item.previous, item.version)) {
        throw new Error("Package transaction would downgrade or reinstall " + item.name);
      }
    }
    const plan = { folders: (box.shares || []).map(item => [item.fingerprint, item.mode]), network: box.network ?? true, display: Boolean(box.display), boxId: box.prospective ? null : box.id, grant: box.grant?.fingerprint || null, base: box.packageImage || base.image, name, operation,
      removals: operation === "uninstall" ? [{ name, version: before.get(name) }] : [], changes,
      downloadBytes: changes.reduce((n, item) => n + item.downloadBytes, 0),
      installedBytes: changes.reduce((n, item) => n + item.installedBytes, 0) };
    plan.digest = createHash("sha256").update(JSON.stringify(plan)).digest("hex");
    if (approved === undefined) return plan;
    if (approved !== plan.digest) throw Object.assign(new Error("Package plan changed. Review it again."), { code: "BOX_PLAN_CHANGED" });
    await budget(plan);
    signal?.throwIfAborted();
    await fetchPackages(adapter, run, plan, report);
    // Close cancellation synchronously before creating a Box or recording intent.
    signal?.throwIfAborted();
    report?.("install");
    await admit();
    await adapter.apply(run, operation, name);
    report?.("verify");
    const after = await adapter.inventory(run);
    const expected = new Map(before);
    for (const item of changes) expected.set(item.name, item.version);
    for (const item of plan.removals) expected.delete(item.name);
    if (expected.size !== after.size || [...expected].some(([id, version]) => after.get(id) !== version)) {
      throw new Error("Package result differs from the approved transaction");
    }
    const installed = { ...box.packages };
    if (operation === "uninstall") delete installed[name];
    for (const item of changes) {
      if (item.name !== name && !Object.hasOwn(installed, item.name)) continue;
      const files = lines(await adapter.files(run, item.name));
      const commands = files.filter(file => /^\/usr\/bin\/[A-Za-z0-9._+-]+$/.test(file));
      installed[item.name] = { version: item.version, repository: item.repository, commands, ...await inspectDesktop(run, files, commands, item.name) };
    }
    const { stdout } = await runtime.run(["commit", "--quiet", "--format", "oci",
      "--change", "LABEL io.appmage.packages=" + box.id,
      "--change", "LABEL io.appmage.profile=" + box.profile, worker]);
    const packageImage = stdout.trim().replace(/^sha256:/, "");
    await runtime.verifyPackageImage(box, packageImage);
    return { packageImage, packages: installed, plan };
  }, signal);
}

const catalogScripts = {
  ubuntu: String.raw`set -euo pipefail
apt-cache dumpavail | awk '
  /^Package: / {name=$2}
  /^Version: / {version=$2}
  /^Section: / {section=$2}
  /^Description(-en)?: / {sub(/^[^:]*: /,""); description=$0}
  /^$/ {if(name && version) print name "\t" version "\t" section "\t" substr(description,1,200); name=version=section=description=""}
'`,
  arch: String.raw`set -euo pipefail
pacman -Ss . | awk '
  /^[^ ]/ {split($1, parts, "/"); repo=parts[1]; name=parts[2]; version=$2; next}
  /^ +/ && name {sub(/^ +/,""); print name "\t" version "\t" repo "\t" substr($0,1,200); name=""}
'`
};

// Fixed, non-interactive commands. Never interpolate search strings into a guest.
function workerCommand(runtime, worker) {
  return async (...args) => (await runtime.run(["exec", "--env", "LC_ALL=C",
    "--env", "DEBIAN_FRONTEND=noninteractive", worker, ...args], 24 * 1024 ** 2)).stdout;
}

export async function packageIndex(runtime, profile, progress) {
  const base = linuxProfile(profile);
  await runtime.preflight(base, false, 256 * 1024 * 1024);
  return runtime.stagePackages({ profile, id: randomUUID(), catalog: true }, async worker => {
    const run = workerCommand(runtime, worker);
    progress?.("download");
    await adapters[profile].refresh(run);
    progress?.("index");
    const text = await run("bash", "-c", catalogScripts[profile]);
    if (!text.trim() || !text.includes("\t")) throw new Error("Empty package index");
    return text;
  });
}

export function searchPackages(index, query, limit = 120) {
  const needle = query.trim().toLowerCase();
  if (needle.length > 256 || /[\r\n\t]/.test(needle)) throw new Error("Invalid package query");
  const matches = new Map();
  const exact = needle && namePattern.test(needle)
    ? index.startsWith(needle + "\t") ? 0 : index.indexOf("\n" + needle + "\t") + 1
    : -1;
  const add = start => {
    const end = index.indexOf("\n", start);
    // Both Bun and Node can keep the entire catalogue alive through a
    // substring. Detach only matched rows before a result leaves the cache.
    const row = Buffer.from(index.slice(start, end < 0 ? undefined : end)).toString();
    const [name, version, section, description] = row.split("\t");
    if (!namePattern.test(name) || !versionPattern.test(version || "") || matches.has(name)) return;
    let reason;
    try { checkPackageName(name); } catch (error) { reason = error.message; }
    matches.set(name, { name, version, section, description, reason });
  };
  if (exact >= 0 && index.startsWith(needle + "\t", exact)) add(exact);
  const pattern = new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "ig");
  while (pattern.lastIndex < index.length && matches.size < limit) {
    const found = pattern.exec(index);
    if (!found) break;
    add(index.lastIndexOf("\n", found.index - 1) + 1);
    const next = index.indexOf("\n", found.index);
    if (next < 0) break;
    pattern.lastIndex = next + 1;
  }
  return [...matches.values()];
}

// Offline search data is advisory. A transaction always resolves again using
// the native package manager and the current generation of its target Box.
export class PackageCatalog {
  constructor(runtime, directory, refresh = packageIndex) {
    this.runtime = runtime;
    this.directory = directory;
    this.refresh = refresh;
    this.requests = new Map();
    this.snapshots = new Map();
  }

  *hintNames(text) {
    for (let start = 0; start < text.length;) {
      const end = text.indexOf("\n", start);
      const row = text.slice(start, end < 0 ? undefined : end);
      start = end < 0 ? text.length : end + 1;
      const [name, version] = row.split("\t", 2);
      if (!versionPattern.test(version || "")) continue;
      try { checkPackageName(name); } catch { continue; }
      yield Buffer.from(name).toString();
    }
  }

  async load(profile) {
    const image = linuxProfile(profile).image;
    const key = createHash("sha256").update(image).digest("hex");
    const file = path.join(this.directory, profile + "-" + key + ".tsv");
    let cached, handle;
    try {
      // Check the actual open file on every search, including after a rename
      // by another session. Avoid decoding the whole index on each keystroke.
      handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
      const info = await handle.stat();
      if (info.isFile() && info.size > 0 && info.size <= 24 * 1024 ** 2) {
        const key = [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join(":");
        const prior = this.snapshots.get(profile);
        cached = prior?.key === key ? prior.text : await handle.readFile("utf8");
        if (Math.abs(Date.now() - info.mtimeMs) < 6 * 3600000) {
          clearTimeout(prior?.expiry);
          const expiry = setTimeout(() => this.snapshots.delete(profile), 60000);
          expiry.unref();
          this.snapshots.set(profile, { key, text: cached, expiry });
          return { text: cached, stale: false, revision: info.mtimeMs };
        }
      }
    } catch (error) { if (error.code !== "ENOENT") throw error; }
    finally { await handle?.close(); }
    clearTimeout(this.snapshots.get(profile)?.expiry);
    this.snapshots.delete(profile);
    const refresh = this.replace(profile, file);
    if (!cached) return refresh;
    return { text: cached, stale: true, refresh };
  }

  async replace(profile, file) {
    const text = await this.refresh(this.runtime, profile, phase => this.requests.get(profile)?.notify?.(profile, phase));
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const temp = file + "." + randomUUID();
    try {
      await writeFile(temp, text, { flag: "wx", mode: 0o600 });
      await rename(temp, file);
    } finally { await rm(temp, { force: true }); }
    return { text, stale: false, revision: (await stat(file)).mtimeMs };
  }

  async search(profile, query, limit, publish, onUpdated) {
    // Share one immutable read and one refresh per distro. Only interactive
    // browsing can return early. Update checks wait for a fresh snapshot.
    let request = this.requests.get(profile);
    if (!request) {
      request = { read: this.load(profile) };
      this.requests.set(profile, request);
      const finish = () => this.requests.delete(profile);
      request.read.then(snapshot => {
        if (!snapshot.refresh) return finish();
        snapshot.refresh.then(() => {
          finish();
          request.notify?.(profile);
        }, finish);
      }, finish);
    }
    if (onUpdated) request.notify = onUpdated;
    let snapshot = await request.read;
    if (snapshot.refresh && (!onUpdated || Array.isArray(query))) {
      try { snapshot = await snapshot.refresh; }
      catch { /* Offline discovery remains advisory. Never propose stale upgrades. */ }
    }
    const { text, stale, revision } = snapshot;
    if (publish) publish(stale ? { stale: true } : { revision, expires: revision + 6 * 3600000, rows: this.hintNames(text) });
    if (!Array.isArray(query)) return searchPackages(text, query, limit).map(record => ({ ...record, stale }));
    if (stale) return [];
    const wanted = new Set(query);
    const records = [];
    let start = 0;
    while (start < text.length && wanted.size) {
      const end = text.indexOf("\n", start);
      const separator = text.indexOf("\t", start);
      if (separator < 0) break;
      const name = text.slice(start, separator);
      if (wanted.delete(name)) {
        const [record] = searchPackages(text.slice(start, end < 0 ? undefined : end), name, 1);
        if (record) records.push(record);
      }
      if (end < 0) break;
      start = end + 1;
    }
    return records;
  }
}
