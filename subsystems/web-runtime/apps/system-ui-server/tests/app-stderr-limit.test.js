// A launched app's stderr reaches the journal, but bounded, and its last words are never lost.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { withStderrLimit } from "../src/server/helpers/app-stderr-limit.js";

const quote = (value) => `'${String(value).replace(/'/g, "'\\''")}'`;
const lines = (text) => text.split("\n").filter(Boolean);
const run = (command, options) => spawnSync("bash", ["-c", withStderrLimit(command, quote, options)], { encoding: "utf8", timeout: 20_000 });

test("a flood is cut to the limit and the crash message at its end is kept", () => {
  const out = lines(run("for i in $(seq 1000); do echo line-$i >&2; done; echo 'it'\\''s CRASHED' >&2; exit 3", { max: 50, keep: 5 }).stderr);
  assert.equal(out.length, 50 + 1 + 5);
  assert.equal(out[0], "line-1");
  assert.match(out[50], /951 more lines/u);
  assert.equal(out.at(-1), "it's CRASHED");
});

test("a quiet app's stderr, exit status and blank lines pass unchanged", () => {
  const result = run("echo a >&2; echo >&2; echo b >&2; exit 7");
  assert.equal(result.status, 7);
  assert.equal(result.stderr, "a\n\nb\n");
});

test("the script survives a double-quoted sh -c, the form used for another user's session", () => {
  const script = withStderrLimit("echo kept >&2", quote);
  const result = spawnSync("sh", ["-c", `sh -c ${JSON.stringify(`bash -c ${quote(script)}`)}`], { encoding: "utf8", timeout: 20_000 });
  assert.equal(result.stderr, "kept\n");
});
