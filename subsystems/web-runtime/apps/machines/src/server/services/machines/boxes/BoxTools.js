import { createHash, randomUUID } from "node:crypto";
import { linuxProfile, runtimeName, workerDownload } from "./LinuxBox.js";

// Run only inside the unprivileged guest. Check the bytes actually installed,
// not just the registry's metadata. A new generation never overwrites a running tool.
const dispatch = 'case "$(head -c 4 "$1" | od -An -tx1 | tr -d " ")" in 7f454c46) exec "$@" ;; *) exec /usr/local/bin/bun "$@" ;; esac';

const download = `
set -eu
umask 077
mkdir -p "$1"
cd "$1"
bun -e '
const [url, integrity, expected, limit, archive] = process.argv.slice(1);
const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(120000) });
if (!response.ok) throw Error("Tool download failed: " + response.status);
const digest = new Bun.CryptoHasher("sha512");
const output = Bun.file(archive).writer();
let bytes = 0;
try {
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > Number(limit)) throw Error("Tool archive exceeds reserved space");
    digest.update(chunk);
    output.write(chunk);
    await output.flush();
  }
} finally { await output.end(); }
if (!bytes || (Number(expected) && bytes !== Number(expected))) throw Error("Tool archive size changed");
if ("sha512-" + digest.digest("base64") !== integrity) throw Error("Tool integrity mismatch");
process.stdout.write(String(bytes));
' "$2" "$3" "$4" "$5" "$6"
`;

const install = `
set -eu
umask 077
cd "$1"
echo '{"private":true}' >package.json
if test -f platform.tgz; then
  # The platform may reuse the wrapper package name under an npm alias.
  # Preserve the two distinct installation keys without a registry re-fetch.
  bun -e '
const name = process.argv[1];
await Bun.write("package.json", JSON.stringify({private:true, dependencies:{
  [name]: "file:./tool.tgz", [name + "-linux-x64"]: "file:./platform.tgz"
}}));
' "$3"
  bun install --ignore-scripts --omit=optional
  bun -e '
const [name, version, kind] = process.argv.slice(1);
const platform = name + "-linux-x64";
const pkg = await Bun.file("node_modules/" + name + "/package.json").json();
const native = await Bun.file("node_modules/" + platform + "/package.json").json();
const aliased = kind === "alias";
const expected = aliased ? "npm:" + name + "@" + version + "-linux-x64" : version;
if (pkg.name !== name || pkg.version !== version || pkg.optionalDependencies?.[platform] !== expected ||
    native.name !== (aliased ? name : platform) || native.version !== (aliased ? version + "-linux-x64" : version))
  throw Error("CLI platform package mismatch");
' "$3" "$4" "$5"
  if test "$5" != alias; then
    # Some wrappers ship a placeholder normally replaced by postinstall.
    # Bind only the matching ELF from the verified Linux package, inside the guest.
    native="$3-linux-x64/$2"
    test ! -L "node_modules/$native"
    test -x "node_modules/$native"
    test "$(head -c 4 "node_modules/$native" | od -An -tx1 | tr -d " ")" = 7f454c46
    ln -sfnT "../$native" "node_modules/.bin/$2"
  fi
  rm -f platform.tgz
else
  bun add --ignore-scripts ./tool.tgz
fi
rm -f tool.tgz
test -f "node_modules/.bin/$2"
`;

function location(box, generation) {
  runtimeName(generation);
  return linuxProfile(box.profile).home + "/.appmage/tools/" + generation;
}

const limit = 512 * 1024 * 1024;
export function toolArchive(url, downloadBytes) {
  const source = new URL(url);
  if (source.origin !== "https://registry.npmjs.org" || source.username || source.password) throw new Error("Untrusted tool archive source");
  if (downloadBytes > limit) throw new Error("Tool archive exceeds reserved space");
  return source;
}

export async function installTool(runtime, box, record, url, { generation = randomUUID(), report, downloadBytes, primaryBytes = downloadBytes, platform, stagingBytes = 0 } = {}) {
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(record.command) || !/^[a-f0-9]{64}$/.test(box.container)) {
    throw new Error("Invalid Box tool identity");
  }
  const source = toolArchive(url, downloadBytes);
  const archives = [{ url: source.href, file: "tool.tgz", bytes: primaryBytes, integrity: record.integrity }];
  if (platform) archives.push({ ...platform, url: toolArchive(platform.url, platform.bytes).href, file: "platform.tgz" });
  await runtime.preflight(linuxProfile(box.profile), false, Math.max(limit, stagingBytes));
  const target = location(box, generation);
  await runtime.stageTool(box, async installer => {
    const staged = "/tmp/installer/package";
    let completed = 0;
    let current;
    await workerDownload(downloadBytes, report, async () => {
      const file = current;
      const prior = completed;
      return prior + Number((await runtime.run(["exec", installer, "stat", "-c", "%s", staged + "/" + file])).stdout);
    }, async () => {
      for (const archive of archives) {
        current = archive.file;
        const result = await runtime.run(["exec", installer, "/bin/sh", "-c", download, "fetch-tool",
          staged, archive.url, archive.integrity, String(archive.bytes || 0), String(limit - completed), current]);
        completed += Number(result.stdout);
        if (completed > limit || !Number.isSafeInteger(completed) || completed <= 0) throw new Error("Invalid tool transfer size");
      }
      return completed;
    });
    report?.("install");
    await runtime.run(["exec", installer, "/bin/sh", "-c", install, "install", staged, record.command,
      ...(platform ? [record.package, record.version, platform.alias ? "alias" : "sibling"] : [])]);
    report?.("verify");
    await runtime.run(["exec", box.container, "mkdir", "-p", "-m", "700", "--", target]);
    await runtime.run(["cp", installer + ":" + staged + "/.", box.container + ":" + target]);
    const entry = target + "/node_modules/.bin/" + record.command;
    // Only the selected executable enters PATH. Dependencies stay private.
    const wrapper = '#!/bin/sh\nset -- "' + entry + '" "$@"\n' + dispatch + '\n';
    await runtime.run(["exec", box.container, "/bin/sh", "-ec",
      'test -f "$1"; umask 077; mkdir "$2"; printf "%s" "$4" >"$2/$3"; chmod 700 "$2/$3"',
      "export-tool", entry, target + "/commands", record.command, wrapper]);
  });
  return { boxId: box.id, generation };
}

// Both halves of the folder name arrive apart and grep reads the whole from its input, so that this check never finds
// its own command line. It starts two programs, however many processes there are: one per process took a minute on a busy
// computer. grep says 2 when a process ended meanwhile; anything above means that the check could not run.
// Needs GNU grep and readlink, as Ubuntu and Arch have them: BusyBox's would miss a running tool without a word.
const running = `
[ -r /proc/self/cmdline ] || exit 3
printf '%s\\n' "$1$2" | grep -qsaF -f - /proc/[0-9]*/cmdline
code=$?
[ "$code" = 0 ] && exit 0
[ "$code" -le 2 ] || exit 3
case "$(readlink /proc/[0-9]*/exe 2>/dev/null)" in *"$1$2"*) exit 0 ;; esac
exit 1
`;

/** Refuse while a program of this generation runs in the Box: switching deletes its files. */
export async function assertToolIdle(runtime, box, generation) {
  runtimeName(generation);
  const half = generation.length >> 1;
  try { await runtime.run(["exec", box.container, "/bin/sh", "-c", running, "tool-running", generation.slice(0, half), generation.slice(half)]); }
  catch (error) {
    if (error.code === 1) return;
    throw error;
  }
  throw Object.assign(new Error("The tool is in use"), { code: "APP_IN_USE" });
}

const starts = `
home=$(mktemp -d) || exit 0
HOME="$home" timeout 60 /bin/sh -c "$1" tool-starts "$2" --version </dev/null >/dev/null 2>&1
code=$?
rm -rf -- "$home"
exit $code
`;

/** Start the new version once, beside the old one. Not every tool knows --version, so the old one says what success is here. */
export async function assertToolStarts(runtime, box, command, { previous, next }) {
  const answers = async generation => {
    const entry = location(box, generation) + "/node_modules/.bin/" + command;
    try { await runtime.run(["exec", box.container, "/bin/sh", "-c", starts, "tool-starts", dispatch, entry]); return true; }
    catch { return false; }
  };
  if (await answers(next) || !await answers(previous)) return;
  throw Object.assign(new Error("The new version does not start. The version before is still in place."), { code: "UPDATE_UNDONE" });
}

export async function removeTool(runtime, box, generation) {
  const dir = location(box, generation);
  await runtime.run(["exec", box.container, "/bin/rm", "-rf", "--", dir]);
}

// Each Box shell keeps a stable path per selected tool. Switching this link
// atomically also updates Bash's cached command paths in existing tabs.
function exportPath(box, id) {
  if (!/^[a-z0-9][a-z0-9._-]{1,63}$/i.test(id || "")) throw new Error("Invalid CLI catalog ID");
  return linuxProfile(box.profile).home + "/.appmage/exports/" + id;
}

export async function switchTool(runtime, box, id, generation) {
  const link = exportPath(box, id);
  if (!generation) return runtime.run(["exec", box.container, "/bin/rm", "-f", "--", link]);
  const commands = location(box, generation) + "/commands";
  await runtime.run(["exec", box.container, "/bin/sh", "-ec",
    'umask 077; test -d "$1"; mkdir -p "$(dirname "$2")"; ln -sT -- "$1" "$3"; mv -Tf -- "$3" "$2" || { rm -f -- "$3"; exit 1; }',
    "switch-tool", commands, link, link + "." + randomUUID()]);
}

export function profilePath(box, record, accountId) {
  if (box.id !== record.boxId || !record.id) throw new Error("Invalid Box installation");
  const hash = value => createHash("sha256").update(value).digest("hex");
  const root = linuxProfile(box.profile).home + "/.appmage/profiles/" + hash(record.id);
  return accountId ? root + "/" + hash(accountId) : root;
}

export function toolCommand(box, record) {
  if (record.boxId !== box.id || !/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(record.command) || !/^[a-f0-9]{64}$/.test(box.container)) {
    throw new Error("Invalid Box tool identity");
  }
  return { container: box.container, defaultDir: linuxProfile(box.profile).home, entry: location(box, record.generation) + "/node_modules/.bin/" + record.command };
}

// The entrypoint can be either an ELF binary or a script. All interpreter
// selection happens inside the Box and positional parameters stay literal.
export function toolArgs({ container, entry, defaultDir }, interactive = false, home, cwd, preferences = []) {
  const options = home ? ["--env", "HOME=" + home,
    "--env", "CODEX_HOME=" + home + "/codex", "--env", "CLAUDE_CONFIG_DIR=" + home + "/claude"] : [];
  if (cwd || home || defaultDir) options.push("--workdir", cwd || home || defaultDir);
  return ["--remote=false", "exec", interactive ? "-it" : "-i", ...preferences, ...options, container, "/bin/sh", "-c",
    dispatch,
    "box-tool", entry];
}

// Compose a fresh guest-only search path for each new tab. Never add a host shim.
export function shellArgs(box, tools, preferences = []) {
  const dirs = tools.filter(record => record.boxId === box.id)
    .map(record => exportPath(box, record.id));
  return ["--remote=false", "exec", "-it", ...preferences, "--workdir",
    box.grant ? "/project" : linuxProfile(box.profile).home, box.container, "/bin/sh", "-c",
    'for dir do PATH="$PATH:$dir"; done; export PATH; exec /bin/bash -i', "box-shell", ...dirs];
}

// Only CLI tools have a stable command link and shared account profiles.
export function toolGenerations(runtime) {
  return {
    published: (state, id) => state.boxTools?.[id],
    clearInstaller: box => runtime.clearInstaller(box),
    activate: (box, id, generation) => switchTool(runtime, box, id, generation),
    discard: (box, generation) => removeTool(runtime, box, generation),
    removeProfiles(box, id) {
      const profile = profilePath(box, { id, boxId: box.id });
      return runtime.run(["exec", box.container, "/bin/rm", "-rf", "--", profile]);
    }
  };
}
