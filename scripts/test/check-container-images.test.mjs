import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import test from "node:test";

import { check, named } from "../check-container-images.mjs";

const digest = `sha256:${"a".repeat(64)}`;
const sh = (text) => check("scripts/x.sh", text).length;

test("a name with a registry, or of an image made here, is fine", () => {
  for (const image of [`docker.io/library/rust@${digest}`, "mcr.microsoft.com/playwright:v1", "localhost/x:1", "localhost:5000/x:1", "appmage-shell-builder"]) assert.ok(named(image), image);
  for (const image of [`archlinux@${digest}`, "nats:2", "library/nats:2", "org/tool:1"]) assert.ok(!named(image), image);
});

test("a recipe may build on its own earlier stage, not on a short name", () => {
  assert.deepEqual(check("a/Dockerfile", `FROM docker.io/library/rust@${digest} AS base\nFROM base AS two\nFROM two\n`), []);
  assert.equal(check("a/Dockerfile.build", `FROM archlinux@${digest}\n`).length, 1);
  assert.match(check("a/Dockerfile", "ARG X\nFROM --platform=linux/arm64 rust:1\n")[0], /^a\/Dockerfile:2: rust:1 has no registry/u);
});

test("scripts: image variables, defaults and run commands", () => {
  assert.equal(sh('readonly BUILDER_IMAGE="archlinux:base-devel"'), 1);
  assert.equal(sh('NATS_IMAGE="${MESH_TEST_NATS_IMAGE:-nats:2.15.2-alpine}"'), 1);
  assert.equal(sh("docker run --rm \\\n  -v /a:/b \\\n  nats:2 -js"), 1);
  assert.equal(sh('docker run --rm -p 127.0.0.1:4222:4222 -v "$x:/w" -u 1000:1000 docker.io/library/nats:2 -js\n# docker run nats:2\ndocker run appmage-shell-builder sh'), 0);
});

test("one key for a base image with and without its registry, and another for every other change", () => {
  const key = (text) => execFileSync("bash", ["-c", 'source "$1"; container_recipe_sha256', "-", path.resolve(import.meta.dirname, "../lib/container-recipe.sh")], { input: text, encoding: "utf8" }).trim();
  const long = `FROM docker.io/library/archlinux@${digest}\nRUN x\n`;
  assert.equal(key(long), key(long.replace("docker.io/library/", "")));
  assert.notEqual(key(long), key(long.replace("RUN x", "RUN y")));
  assert.notEqual(key(long), key(long.replace("docker.io/library/", "quay.io/other/")));
  assert.notEqual(key("FROM docker.io/library/rust:1\n"), key("FROM rust:1\n"), "a tag is not a fixed content");
});
