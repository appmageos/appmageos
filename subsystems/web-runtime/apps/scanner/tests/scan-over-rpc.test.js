// The three faults a person had with a scan, through the methods the Scanner window calls and a real program in place of
// `scanimage`: a scanner that stops answering, a scan that is cancelled, and a stack of pages in the feeder.
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";
import os from "node:os";
import path from "node:path";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import SystemRpc from "../../system-ui-server/src/server/rpc/SystemRpc.js.transpiled.mjs";

const u32 = value => { const bytes = Buffer.alloc(4); bytes.writeUInt32BE(value); return bytes; };
const chunk = (type, data) => Buffer.concat([u32(data.length), Buffer.from(type), data, u32(0)]);
/** 32 x 3 pixels, one bit each. */
const PNG = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", Buffer.concat([u32(32), u32(3), Buffer.from([1, 0, 0, 0, 0])])),
  chunk("IDAT", deflateSync(Buffer.alloc(3 * 5, 0x0f))), chunk("IEND", Buffer.alloc(0))]);

// Works with and without --batch, as the real one does: the pages of the feeder go into files, or the first page to stdout.
const TOOL = `#!/bin/bash
here=$(dirname "$0"); batch=
for word in "$@"; do case "$word" in
  --all-options) printf '%s\\n' "    --mode Lineart|Gray|Color [Color]" "    --resolution 100|300dpi [300]" "    --source Flatbed|ADF [Flatbed]"; exit 0;;
  --batch=*) batch=\${word#--batch=};;
esac; done
echo $$ > "$here/running"
if [ -e "$here/hangs" ]; then exec sleep 600; fi
if [ -z "$batch" ]; then exec cat "$here/page.png"; fi
for number in 1 2 3; do file=$(printf "$batch" $number); cat "$here/page.png" > "$file"; echo "$file"; done
echo "scanimage: sane_start: Document feeder out of documents" >&2; exit 7
`;

async function scanner({ hangs = false } = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), "scan-rpc-")), bin = path.join(home, "bin"), before = { ...process.env };
  await mkdir(bin);
  await writeFile(path.join(bin, "scanimage"), TOOL, { mode: 0o755 });
  await writeFile(path.join(bin, "page.png"), PNG);
  if (hangs) await writeFile(path.join(bin, "hangs"), "");
  // Bun reads HOME once, at the start: a changed one alone would send the scans to the real home of whoever runs this.
  const { homedir } = os;
  os.homedir = () => home;
  Object.assign(process.env, { HOME: home, XDG_CACHE_HOME: path.join(home, ".cache"), XDG_CONFIG_HOME: path.join(home, ".config"), PATH: `${bin}:${process.env.PATH}` });
  SystemRpc.scanDesk = null;
  const rpc = new SystemRpc({}, { getService: async () => null });
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const pid = async () => Number(await readFile(path.join(bin, "running"), "utf8").catch(() => 0));
  const alive = async () => { try { return Boolean(await pid()) && process.kill(await pid(), 0); } catch { return false; } };
  let settled = false;
  return {
    rpc,
    begin(request) {
      const answer = rpc.scanDocument({ device: "fake:0", resolution: 300, mode: "Lineart", ...request });
      Promise.resolve(answer).then(() => { settled = true; }, () => { settled = true; });
    },
    async running() { for (let n = 0; n < 500 && !await alive(); n += 1) await wait(10); assert.ok(await alive(), "the scanning program started"); },
    /** True once the scan is over: the method has answered, and where it answers at once, the state says so. */
    async over() {
      for (let n = 0; n < 300; n += 1) {
        const scan = settled && await rpc.getScanState?.();
        if (settled && !["scanning", "saving"].includes(scan?.scan?.status)) return true;
        await wait(10);
      }
      return false;
    },
    async stopped() { for (let n = 0; n < 300 && await alive(); n += 1) await wait(10); return !await alive(); },
    files: () => readdir(path.join(home, "Pictures", "Scans")).then(names => names.sort(), () => []),
    read: name => readFile(path.join(home, "Pictures", "Scans", name)),
    async end() {
      if (await alive()) process.kill(await pid(), "SIGKILL");
      for (const key of Object.keys(process.env)) if (!(key in before)) delete process.env[key];
      Object.assign(process.env, before);
      os.homedir = homedir;
      SystemRpc.scanDesk = null;
      await rm(home, { recursive: true, force: true });
    }
  };
}

test("a scan ends by itself when the scanner has sent nothing for minutes", async () => {
  mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.now() });
  const desk = await scanner({ hangs: true });
  try {
    desk.begin();
    await desk.running();
    mock.timers.tick(5 * 60_000);
    assert.ok(await desk.over(), "the scan still waits for the scanner after five minutes of silence");
    assert.ok(await desk.stopped(), "the scanning program still holds the scanner");
    assert.deepEqual(await desk.files(), []);
  } finally { mock.timers.reset(); await desk.end(); }
});

test("Cancel ends the scanning program and leaves no file", async () => {
  const desk = await scanner({ hangs: true });
  try {
    desk.begin();
    await desk.running();
    await desk.rpc.cancelScan?.();
    assert.ok(await desk.stopped(), "the scanner goes on after Cancel");
    assert.ok(await desk.over());
    assert.deepEqual(await desk.files(), []);
  } finally { await desk.end(); }
});

test("all pages in the feeder come into one PDF", async () => {
  const desk = await scanner();
  try {
    desk.begin({ source: "ADF", kind: "pdf" });
    assert.ok(await desk.over());
    const files = await desk.files();
    assert.equal(files.length, 1);
    const pages = (await desk.read(files[0])).toString("latin1").match(/\/Type\s*\/Page\b(?!s)/gu)?.length || 1;
    assert.equal(pages, 3, "pages of the feeder that were kept");
  } finally { await desk.end(); }
});
