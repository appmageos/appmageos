// The build fetches the local voice itself, and keeps only files with the size and SHA-256 we checked.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fetchFile, fetchSource, speechFiles } from "../fetch-speech-inputs.mjs";

const good = Buffer.from("a checked voice");
const file = { place: "models/x/voice.bin", url: "https://example.test/voice.bin", bytes: good.length, sha256: createHash("sha256").update(good).digest("hex") };
const folder = async (t) => { const dir = await mkdtemp(path.join(tmpdir(), "speech-")); t.after(() => rm(dir, { recursive: true, force: true })); return dir; };

test("every file of the image's voice has an https address, a size and a hash", () => {
  const files = speechFiles();
  assert.equal(files.length, 37);
  assert.equal(new Set(files.map((f) => f.url)).size, 37);
  for (const f of files) { assert.match(f.url, /^https:\/\//u); assert.match(f.sha256, /^[0-9a-f]{64}$/u); assert.ok(f.bytes > 0); }
});

test("a missing file is fetched once, and one that is there is not fetched again", async (t) => {
  const cache = await folder(t);
  let asked = 0;
  const get = async () => { asked++; return new Response(good); };
  assert.equal(await fetchFile(cache, file, { get }), true);
  assert.equal(await fetchFile(cache, file, { get }), false);
  assert.equal(asked, 1);
  assert.deepEqual(await readFile(path.join(cache, file.place)), good);
});

test("a changed file of the same size stops the build and leaves nothing behind", async (t) => {
  const cache = await folder(t);
  const get = async () => new Response(Buffer.from("a changed voice"));
  await assert.rejects(fetchFile(cache, file, { get, tries: 1 }), /not the file we checked/u);
  assert.deepEqual(await readdir(path.join(cache, "models/x")), []);
});

test("the source is taken at exactly the named revision", async (t) => {
  const from = await folder(t), cache = await folder(t);
  const git = (...args) => execFileSync("git", ["-C", from, "-c", "user.name=t", "-c", "user.email=t@example.test", ...args], { encoding: "utf8" }).trim();
  git("init", "-q");
  await writeFile(path.join(from, "a"), "1"); git("add", "a"); git("commit", "-qm", "one");
  const source = { url: `file://${from}`, revision: git("rev-parse", "HEAD") };
  assert.equal(await fetchSource(cache, source), true);
  assert.equal(await fetchSource(cache, source), false);
  await assert.rejects(fetchSource(await folder(t), { ...source, revision: "0".repeat(40) }));
});

test("the engine's source archive is the same on a computer whose git changes files on the way out", async (t) => {
  const folder = await mkdtemp(path.join(tmpdir(), "speech-archive-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const script = await readFile(new URL("../fetch-moonshine.sh", import.meta.url), "utf8");
  const command = script.match(/^(?:GIT_CONFIG[^\n]*\\\n\s*)?git -C "\$cache\/moonshine" archive [^\n]*$/m)?.[0];
  assert.ok(command, "the archive command was not found");
  const repo = path.join(folder, "moonshine");
  await mkdir(path.join(repo, "core"), { recursive: true });
  await writeFile(path.join(repo, ".gitattributes"), "*.a filter=lfs\n");
  await writeFile(path.join(repo, "core/lib.a"), "pointer\n");
  await writeFile(path.join(repo, "LICENSE"), "MIT\n");
  await writeFile(path.join(folder, "plain"), "");
  await writeFile(path.join(folder, "lfs"), '[filter "lfs"]\n\tsmudge = sed s/pointer/large/\n\trequired = true\n');
  const sh = (line, config) => promisify(execFile)("bash", ["-euc", line], { env: { ...process.env, cache: folder, revision: "HEAD", work: folder, GIT_CONFIG_GLOBAL: path.join(folder, config), GIT_CONFIG_SYSTEM: "/dev/null" } });
  await sh(`cd "$cache/moonshine" && git init -q && git add . && git -c user.name=t -c user.email=t@t commit -qm t`, "plain");
  const archives = [];
  for (const config of ["plain", "lfs"]) {
    await sh(command, config);
    archives.push(await readFile(path.join(folder, "source.tar"), "latin1"));
  }
  assert.equal(archives[1], archives[0]);
});
