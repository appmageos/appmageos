// A launched app's stderr reaches the journal, but bounded, and its last words are never lost.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { withStderrLimit } from "../src/server/helpers/app-stderr-limit.js";

const lines = (text) => text.split("\n").filter(Boolean);
/** Runs a program (and its arguments) with its stderr limited. */
const start = (argv, options) => { const [file, ...args] = withStderrLimit(argv, options); return spawnSync(file, args, { encoding: "utf8", timeout: 20_000 }); };
const run = (script, options) => start(["bash", "-c", script], options);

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

test("the app gets its arguments exactly as given, whatever is in them", () => {
  const given = ["two words", "it's", '"', "$HOME", "`x`", "$(x)", "a\nb", "-n", "", "தமிழ்", "ملف"];
  const result = start([process.execPath, "-e", "process.stdout.write(JSON.stringify(process.argv.slice(1)))", "--", ...given]);
  assert.deepEqual(JSON.parse(result.stdout), given);
});

test("the unit's description stays one line", () => {
  assert.ok(withStderrLimit(["/usr/bin/true"]).every((part) => !part.includes("\n")));
});
