// Producer only. The client receives a pinned archive and never runs the build recipe.
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs, promisify } from "node:util";
import { wineRecipe } from "./lib/wine-recipe.mjs";

const { values } = parseArgs({ options: { store: { type: "string" }, build: { type: "boolean" } } });
if (!process.getuid() || process.arch !== "x64") throw Error("Use a rootless x86-64 producer");
const storage = values.store ? ["--root", path.resolve(values.store, "store"), "--runroot", path.resolve(values.store, "run"), "--storage-driver", "overlay"] : [];
const podman = (...args) => promisify(execFile)("/usr/bin/podman", ["--remote=false", ...storage, ...args], { timeout: 1800000, maxBuffer: 8 * 1024 ** 2 });
const recipe = createHash("sha256").update(wineRecipe).digest("hex");
const tag = "localhost/appmage-wine:" + recipe;
const root = path.resolve("dist/subsystems/boxes/wine");
await mkdir(root, { recursive: true });
const stage = await mkdtemp(path.join(root, ".stage-"));
try {
  if (values.build) {
    await writeFile(path.join(stage, "Containerfile"), wineRecipe, { mode: 0o600 });
    await podman("build", "--quiet", "--layers=false", "--force-rm", "--http-proxy=false", "--pull=missing",
      "--label", "io.appmage.recipe=" + recipe, "--tag", tag, stage);
  }
  const [runner] = JSON.parse((await podman("image", "inspect", tag)).stdout);
  if (runner.Labels?.["io.appmage.recipe"] !== recipe || runner.Architecture !== "amd64" || runner.Os !== "linux" ||
      !/^[a-f0-9]{64}$/.test(runner.Id)) throw Error("Invalid producer image");
  const archive = path.join(stage, "wine.tar");
  await podman("save", "--quiet", "--format", "oci-archive", "--output", archive, tag);
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(archive)) hash.update(chunk);
  const sha256 = hash.digest("hex");
  const size = (await stat(archive)).size;
  await rename(archive, path.join(root, sha256 + ".tar"));
  process.stdout.write(JSON.stringify({ recipe, imageId: runner.Id, size, sha256 }, null, 2) + "\n");
} finally {
  await rm(stage, { recursive: true, force: true });
}
