// The development container and `docker` on Podman, with a podman that only writes down what it is asked. The real thing
// runs by hand (develop-on-appmageos.md).
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const ROOT = path.resolve(import.meta.dirname, "../..");
const SCRIPT = path.join(ROOT, "scripts/dev-container.sh");
const FAKE = `#!/usr/bin/env bash
printf '%s\\x1f' "$@" >> "$FAKE_DIR/calls"; echo >> "$FAKE_DIR/calls"
case "$1 $2" in
  "container exists") [ -e "$FAKE_DIR/key" ] ;;
  "container inspect") case "$*" in *dev.key*) cat "$FAKE_DIR/key" ;; *dev.root*) echo "$FAKE_ROOT" ;; *) echo true ;; esac ;;
  "image exists") [ -e "$FAKE_DIR/image" ] ;;
  "info --format") echo "$FAKE_DIR" ;;
  "build "*) touch "$FAKE_DIR/image" ;;
  "run --detach") for a in "$@"; do case "$a" in org.appmage.dev.key=*) echo "\${a#*=}" > "$FAKE_DIR/key" ;; esac; done ;;
  "rm --force") rm -f "$FAKE_DIR/key" ;;
esac
`;

function setup(t) {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "dev-container-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, "podman"), FAKE);
  chmodSync(path.join(dir, "podman"), 0o755);
  const env = { PATH: process.env.PATH, HOME: dir, FAKE_DIR: dir, FAKE_ROOT: ROOT, APPMAGE_PODMAN: path.join(dir, "podman") };
  const calls = () => { try { return readFileSync(path.join(dir, "calls"), "utf8").trimEnd().split("\n").map((line) => line.split("\x1f").slice(0, -1)); } catch { return []; } };
  const run = (...args) => spawnSync("bash", [SCRIPT, ...args], { env, cwd: ROOT, encoding: "utf8" });
  return { dir, env, calls, run, started: () => calls().filter((c) => c[0] === "run") };
}

test("docker on Podman keeps Docker's file owners, and the caller's own options win", (t) => {
  const { env, calls } = setup(t);
  const docker = (...args) => execFileSync(path.join(ROOT, "scripts/dev-container/docker"), args, { env });
  docker("run", "--rm", "--user", "1000:1000", "x", "sh", "-c", "a b");
  docker("container", "create", "x");
  docker("image", "inspect", "x");
  assert.deepEqual(calls(), [
    ["run", "--userns=keep-id", "--user", "root", "--security-opt", "label=disable", "--rm", "--user", "1000:1000", "x", "sh", "-c", "a b"],
    ["create", "--userns=keep-id", "--user", "root", "--security-opt", "label=disable", "x"],
    ["image", "inspect", "x"],
  ]);
});

test("create makes one container, a second time changes nothing, other options replace it only when told to", (t) => {
  const { run, started, calls } = setup(t);
  assert.equal(run("create", "--port", "3000").status, 0);
  const args = started()[0];
  assert.ok(args.includes("127.0.0.1:3000:3000"), "a port is for this computer only");
  assert.ok(args.includes(`${ROOT}:${ROOT}`), "the checkout is at its own place");
  assert.ok(args.includes("--userns=keep-id:uid=1000,gid=1000"));
  assert.equal(args[args.indexOf("--group-add") + 1], "keep-groups", "a device for a group's members, such as /dev/kvm, stays usable");
  assert.ok(args.includes("USER=dev"), "bootstrap.sh and run-vm.sh read USER");
  assert.equal(run("create", "--port", "3000").status, 0);
  assert.equal(started().length, 1);
  assert.equal(calls().filter((c) => c[0] === "build").length, 1);
  const other = run("create", "--port", "3001");
  assert.equal(other.status, 1);
  assert.match(other.stderr, /--recreate/u);
  assert.equal(started().length, 1);
  assert.equal(run("create", "--port", "3001", "--recreate").status, 0);
  assert.equal(started().length, 2);
  assert.ok(!calls().some((c) => c[0] === "volume"), "its data stays");
});

test("a folder inside one already given is no mount of its own, and the build's work folder is gone before anything runs", (t) => {
  const { run, started, dir } = setup(t);
  mkdirSync(path.join(dir, "other/inner"), { recursive: true });
  assert.equal(run("create", "--mount", path.join(dir, "other")).status, 0);
  assert.equal(run("create", "--mount", path.join(dir, "other"), "--mount", path.join(dir, "other/inner")).status, 0, "the same container");
  assert.equal(started().length, 1);
  run("remove");
  rmSync(path.join(dir, "image"));
  run("run", "true");
  assert.deepEqual(readdirSync(dir).filter((name) => name.startsWith("appmage-dev.")), []);
});

test("the desktop and the SSH agent are given only when asked for", (t) => {
  const { run, started, dir, env } = setup(t);
  mkdirSync(path.join(dir, "run"));
  const listener = "import socket,sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])";
  for (const name of ["wayland-1", "agent"]) execFileSync("python3", ["-c", listener, path.join(dir, "run", name)]);
  Object.assign(env, { XDG_RUNTIME_DIR: path.join(dir, "run"), WAYLAND_DISPLAY: "wayland-1", SSH_AUTH_SOCK: path.join(dir, "run/agent") });
  assert.equal(run("create").status, 0);
  assert.ok(!started()[0].some((arg) => arg.includes("host-display") || arg.includes("host-ssh-agent")));
  assert.equal(run("create", "--display", "--ssh-agent", "--recreate").status, 0);
  assert.ok(started()[1].includes(`${dir}/run/wayland-1:/run/host-display`));
  assert.ok(started()[1].includes(`${dir}/run/agent:/run/host-ssh-agent`));
});

test("remove keeps the data unless told, and wrong input starts nothing", (t) => {
  const { run, calls, started } = setup(t);
  run("create");
  assert.equal(run("remove").status, 0);
  assert.ok(!calls().some((c) => c[0] === "volume"));
  assert.equal(run("remove", "--with-data").status, 0);
  assert.deepEqual(calls().at(-1), ["volume", "rm", "--force", "appmage-dev-home", "appmage-dev-runtime"]);
  for (const bad of [["create", "--port", "0.0.0.0:1:1"], ["create", "--mount", "/nowhere"], ["create", "--what"], ["--name", "a b", "create"], ["run"]]) assert.notEqual(run(...bad).status, 0, bad.join(" "));
  assert.equal(started().length, 1);
});

test("a command's exit code comes back", (t) => {
  const { run, env, dir } = setup(t);
  run("create");
  writeFileSync(path.join(dir, "podman"), FAKE.replace('case "$1 $2" in', '[ "$1" = exec ] && [ "$2" = --interactive ] && exit 7\ncase "$1 $2" in'));
  assert.equal(run("run", "false").status, 7);
  assert.equal(spawnSync("bash", [SCRIPT, "status"], { env: { ...env, APPMAGE_DEV_CONTAINER: "1" } }).status, 1, "not inside itself");
});

test("the container has the base image and snapshot of the pinned builder", () => {
  const read = (file) => readFileSync(path.join(ROOT, file), "utf8");
  const pins = (text) => [text.match(/^FROM (\S+)/mu)[1], text.match(/repos\/(\d{4}\/\d{2}\/\d{2})/u)[1]];
  assert.deepEqual(pins(read("scripts/dev-container/Containerfile")), pins(read("subsystems/web-runtime/shell/Dockerfile.build")));
});

test("bootstrap on AppMageOS names the container and touches nothing", (t) => {
  const { dir, env } = setup(t);
  writeFileSync(path.join(dir, "os-release"), "ID=appmageos\nID_LIKE=arch\n");
  const result = spawnSync("bash", [path.join(ROOT, "scripts/bootstrap.sh"), "--check"], { env: { ...env, APPMAGE_OS_RELEASE: path.join(dir, "os-release") }, encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /scripts\/dev-container\.sh run \.\/scripts\/bootstrap\.sh --check/u);
});

/** A clone and a computer where everything is installed except Bun; no container engine answers. */
function computer(t) {
  const { dir, env } = setup(t);
  const root = path.join(dir, "clone");
  const bin = path.join(dir, "bin");
  for (const folder of [path.join(root, "scripts/dev-container"), bin, path.join(dir, "disk"), path.join(dir, ".local/bin")]) mkdirSync(folder, { recursive: true });
  const program = (file, text) => { writeFileSync(file, `#!/bin/bash\n${text}\n`); chmodSync(file, 0o755); };
  for (const file of ["scripts/bootstrap.sh", "scripts/dev-container/docker"]) writeFileSync(path.join(root, file), readFileSync(path.join(ROOT, file)));
  // makepkg's helper files are looked for at a fixed place: here it is one of this made-up computer, which has them.
  const makepkg = path.join(dir, "makepkg"), script = path.join(root, "scripts/bootstrap.sh"), text = readFileSync(script, "utf8");
  assert.ok(text.includes("/usr/share/makepkg/"));
  mkdirSync(path.join(makepkg, "util"), { recursive: true });
  writeFileSync(path.join(makepkg, "util/message.sh"), "");
  writeFileSync(script, text.replaceAll("/usr/share/makepkg/", `${makepkg}/`));
  program(path.join(root, "scripts/fetch-bun.sh"), 'mkdir -p "$(dirname "$0")/../.runtime/cache/bun"');
  for (const tool of ["git", "rsync", "bzip2", "jq", "curl", "pipx", "just", "qemu-system-x86_64", "qemu-img", "swtpm", "sshpass", "zstd", "openssl", "freshclam", "sigtool", "pacman", "mkosi"]) program(path.join(bin, tool), "exit 0");
  program(path.join(bin, "podman"), '[ "$1" != info ]');
  program(path.join(bin, "node"), "echo 26");
  for (const tool of ["bash", "sh", "python3", "uname", "dirname", "readlink", "mkdir", "ln", "df", "awk", "cat", "grep", "tr", "id", "cmp", "install", "sed", "rm"]) execFileSync("ln", ["-s", execFileSync("which", [tool], { encoding: "utf8" }).trim(), path.join(bin, tool)]);
  writeFileSync(path.join(dir, "os-release"), "ID=arch\nPRETTY_NAME=Test\n");
  const bootstrap = () => spawnSync("bash", [path.join(root, "scripts/bootstrap.sh")], { env: { HOME: dir, USER: "t", PATH: bin, APPMAGE_OS_RELEASE: path.join(dir, "os-release"), APPMAGE_RUNTIME_DIR: path.join(dir, "disk"), FAKE_DIR: env.FAKE_DIR }, encoding: "utf8" });
  return { dir, root, bin, program, bootstrap, docker: path.join(dir, ".local/bin/docker") };
}

test("bootstrap links .runtime to the chosen disk before the first download lands in it", (t) => {
  const { dir, root, bin, program, bootstrap } = computer(t);
  program(path.join(bin, "docker"), "exit 1");
  const result = bootstrap();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(realpathSync(path.join(root, ".runtime")), path.join(dir, "disk"));
});

test("bootstrap gives a computer with only Podman our docker, renews its own older one, and leaves a person's file alone", (t) => {
  const { bootstrap, docker, program } = computer(t);
  const ours = readFileSync(path.join(ROOT, "scripts/dev-container/docker"), "utf8");
  const first = bootstrap();
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.equal(readFileSync(docker, "utf8"), ours);
  assert.match(first.stdout, /used for everything you run/u);
  program(docker, '# appmage-docker-on-podman (older)\n[ "$1" != info ] && echo podman');
  assert.equal(bootstrap().status, 0);
  assert.equal(readFileSync(docker, "utf8"), ours);
  program(docker, '[ "$1" != info ] && echo podman of mine');
  const theirs = readFileSync(docker, "utf8");
  const result = bootstrap();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /is a file of yours and stays/u);
  assert.equal(readFileSync(docker, "utf8"), theirs);
});
