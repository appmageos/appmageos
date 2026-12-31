// The meshd fuzz targets run in CI. `just mesh-fuzz` and the check.yml job run
// scripts/just/mesh-fuzz.sh, which fuzzes every target fuzz/Cargo.toml declares, in the pinned image.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";

const root = new URL("../", import.meta.url);
const read = (p) => readFile(new URL(p, root), "utf8");

test("every fuzz target file is declared, and every declared target has its file", async () => {
  const manifest = await read("subsystems/mesh/meshd/fuzz/Cargo.toml");
  const declared = [...manifest.matchAll(/\[\[bin\]\]\s*\nname = "([^"]+)"\s*\npath = "([^"]+)"/g)].map((m) => [m[1], m[2]]);
  const files = (await readdir(new URL("subsystems/mesh/meshd/fuzz/fuzz_targets/", root))).filter((f) => f.endsWith(".rs"));
  assert.deepEqual(declared.map(([, p]) => p.replace("fuzz_targets/", "")).sort(), files.sort());
  for (const [name, path] of declared) assert.equal(path, `fuzz_targets/${name}.rs`, "cargo fuzz run <name> finds its file");
  assert.ok(declared.length >= 2, "map decoder and frames at least");
});

test("the runner takes its targets from fuzz/Cargo.toml and fails on a finding", async () => {
  const script = await read("scripts/just/mesh-fuzz.sh");
  assert.match(script, /mapfile -t targets < <\(awk .*"\$mesh\/meshd\/fuzz\/Cargo\.toml"\)/);
  assert.match(script, /for t in "\$\{targets\[@\]\}"; do/);
  assert.match(script, /cargo \+\\\$MESH_FUZZ_NIGHTLY fuzz run/);
  assert.match(script, /-max_total_time=\$seconds/);
  assert.match(script, /status=1/);
  assert.match(script, /exit "\$status"/);
  assert.match(script, /--test fuzz_smoke/);
  assert.match(script, /ensure-mesh-fuzz-image\.sh/);
  assert.doesNotMatch(script, /\bcargo (\+\S+ )?fuzz run (map_decoder|frames)\b/, "no hand-listed targets");
});

test("the image is pinned: base by digest, nightly by date, cargo-fuzz by version", async () => {
  const dockerfile = await read("subsystems/mesh/meshd/fuzz/Dockerfile");
  assert.match(dockerfile, /^FROM docker\.io\/library\/rust@sha256:[0-9a-f]{64}$/m);
  assert.match(dockerfile, /MESH_FUZZ_NIGHTLY=nightly-\d{4}-\d{2}-\d{2}/);
  assert.match(dockerfile, /CARGO_FUZZ_VERSION=\d+\.\d+\.\d+/);
  assert.match(dockerfile, /install cargo-fuzz --version "\$\{CARGO_FUZZ_VERSION\}" --locked/);
});

test("just mesh-fuzz and the CI job both run it", async () => {
  const justfile = await read("Justfile");
  assert.match(justfile, /^mesh-fuzz \*args:\n {4}@bash scripts\/just\/mesh-fuzz\.sh "\$@"$/m);
  const ci = await read(".github/workflows/check.yml");
  assert.match(ci, /^ {2}mesh-fuzz:$/m);
  assert.match(ci, /run: bash scripts\/just\/mesh-fuzz\.sh --seconds \d+/);
});
