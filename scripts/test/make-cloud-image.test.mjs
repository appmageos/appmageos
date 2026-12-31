import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, readlink, readdir, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../make-cloud-image.sh", import.meta.url));
const run = (...args) => spawnSync("bash", [script, ...args], { encoding: "utf8" });

test("a wrong call or an image that is not the published one is refused before anything is written", async () => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "cloud-image-"));
  try {
    const image = path.join(folder, "os.img"), out = path.join(folder, "out");
    await writeFile(image, "not an image");
    const sum = createHash("sha256").update("not an image").digest("hex");
    for (const [args, reason] of [
      [[image, out, "--sha256", sum], /--cloud is/u],
      [[image, out, "--cloud", "other", "--sha256", sum], /--cloud is/u],
      [[image, out, "--cloud", "raw"], /--sha256 is/u],
      [[image, out, "--cloud", "raw", "--sha256", sum, "--size", "2"], /--size is/u],
      [[path.join(folder, "none"), out, "--cloud", "raw", "--sha256", sum], /no such image/u],
      [[image, out, "--cloud", "raw", "--sha256", "0".repeat(64)], /run as root|not the published one|is missing/u]
    ]) {
      const result = run(...args);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, reason);
    }
    assert.deepEqual(await readdir(folder), ["os.img"]);
  } finally { await rm(folder, { recursive: true, force: true }); }
});

test("no way in by password; SSH only when asked for, and then only with a key from the metadata", async () => {
  const text = await readFile(script, "utf8");
  assert.match(text, /live-account-disabled/u);
  assert.doesNotMatch(text, /chpasswd|passwd |ssh-(?:rsa|ed25519) /u);
  const [before, rest] = text.split('if [[ -n "$SSH" ]]; then\n');
  const [ssh, after] = rest.split("\nfi\n");
  assert.match(before, /; SSH=\n/u, "off unless asked for");
  for (const part of [before, after]) assert.doesNotMatch(part, /sshd|multi-user\.target\.wants|authorized_keys/u);
  assert.match(ssh, /sshd\.service\.d\/10-cloud-key\.conf <<'UNIT'\n\[Unit\]\nConditionPathExists=\/run\/appmage-cloud\/authorized_keys\n/u);
  assert.match(ssh, /PasswordAuthentication no\nKbdInteractiveAuthentication no\nMatch User root\n {4}AuthorizedKeysFile \/run\//u);
  assert.match(ssh, /wants\/sshd\.service"/u, "the firewall opens the port for an enabled SSH only");
});

test("the start system, which has no network, does not wait for a cloud's metadata", async () => {
  const mask = new URL("../../mkosi.initrd.include/mkosi.extra/etc/systemd/system-generators/systemd-imds-generator", import.meta.url);
  assert.equal(await readlink(mask), "/dev/null");
});

test("a copy without a graphics device skips the login screen and never masks it", async () => {
  const text = await readFile(script, "utf8");
  assert.match(text, /greetd\.service\.d\/10-cloud-screen\.conf <<'UNIT'\n\[Unit\]\nConditionPathExistsGlob=\/dev\/dri\/card\*\nUNIT/u);
  assert.doesNotMatch(text, /\/dev\/null [^\n]*greetd|mask[^\n]*greetd\.service/u, "boot-complete.target requires greetd");
});
