import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "../..");
const read = (file) => readFileSync(path.join(root, file), "utf8");
const lib = path.join(root, "scripts/lib/arch-keyring.sh");
const pin = (name) => read("scripts/lib/arch-keyring.sh").match(new RegExp(`^readonly ${name}="([^"]+)"$`, "m"))[1];
const recipes = ["subsystems/web-runtime/shell/Dockerfile.build", "scripts/dev-container/Containerfile"];

test("the container recipes renew the keys with the pinned list, before any package is installed", () => {
  for (const file of recipes) {
    const lines = read(file).split("\n");
    const at = lines.findIndex((line) => line.endsWith("# packager keys only"));
    assert.ok(at > 0, file);
    assert.ok(at < lines.findIndex((line) => line.includes("pacman -Syu")), file);
    assert.ok(lines[at].includes(`archlinux-keyring-${pin("ARCH_KEYRING_VERSION")}-any`), file);
    assert.ok(lines[at].includes(`echo "${pin("ARCH_KEYRING_SHA256")}  /tmp/$f" | sha256sum -c -`), file);
  }
});

test("renewing the keys gives a container recipe no new key, any other change does", () => {
  const key = (input) => execFileSync("bash", ["-c", 'source "$1"; container_recipe_sha256', "-",
    path.join(root, "scripts/lib/container-recipe.sh")], { input, encoding: "utf8" });
  const recipe = read(recipes[0]);
  const without = recipe.split("\n").filter((line) => !line.endsWith("# packager keys only")).join("\n");
  assert.notEqual(recipe, without);
  assert.equal(key(recipe), key(without));
  assert.notEqual(key(recipe), key(recipe.replace("wayfire", "wayfire vim")));
});

test("the image build hands the list to both of mkosi's package steps", () => {
  assert.match(read("scripts/build-os.sh"), /--sandbox-tree "\$KEYRING_TREE" --tools-tree-sandbox-tree "\$KEYRING_TREE"/);
});

test("a package that is not the pinned one is refused and leaves nothing behind", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "arch-keyring-"));
  try {
    mkdirSync(path.join(dir, "bin"));
    writeFileSync(path.join(dir, "bin/curl"), '#!/bin/sh\nwhile [ $# -gt 0 ]; do [ "$1" = --output ] && echo other > "$2"; shift; done\n');
    chmodSync(path.join(dir, "bin/curl"), 0o755);
    assert.throws(() => execFileSync("bash", ["-c", 'source "$1"; arch_keyring_tree "$2/cache"', "-", lib, dir],
      { env: { ...process.env, PATH: `${dir}/bin:${process.env.PATH}` }, stdio: "pipe" }), /not the pinned one/);
    assert.deepEqual(readdirSync(dir), ["bin"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
