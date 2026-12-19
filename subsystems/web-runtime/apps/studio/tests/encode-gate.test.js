// 2026-12-11: a draft build started five proxy encodes within a second (~650 MB each on a 7.2 GB machine); the
// OOM killer took ffmpeg twice, the encodes restarted at the same width and the machine went down. Encodes now pass
// through a memory gate (render/EncodeGate.js).
import { describe, test, expect } from "bun:test";
import { mkdtemp, rm, writeFile, chmod, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { OfflineRenderer } from "../src/server/render/OfflineRenderer.js";
import { EncodeGate, encodeSlots, encodeBytes, killedForMemory, ENCODE_MEMORY } from "../src/server/render/EncodeGate.js";

const GB = 1e9;
const small = { total: 7.2 * GB, available: 3.0 * GB };

// a stub ffmpeg: counts how many run at once (a log of +1/-1 lines), holds for 150 ms, writes its output file
async function stubFfmpeg(dir, { failFirst = false } = {}) {
  const bin = path.join(dir, "ffmpeg");
  await writeFile(bin, `#!/bin/sh
echo + >> ${dir}/log
sleep 0.15
for a; do out="$a"; done
if [ ${failFirst ? 1 : 0} = 1 ] && [ ! -e ${dir}/failed ]; then : > ${dir}/failed; echo - >> ${dir}/log; echo "Killed (oom)" >&2; exit 137; fi
: > "$out"
echo - >> ${dir}/log
`);
  await chmod(bin, 0o755);
  return bin;
}
const peak = log => { let n = 0, max = 0; for (const c of log.trim().split("\n")) { n += c === "+" ? 1 : -1; max = Math.max(max, n); } return max; };
const facts = { width: 1920, height: 1080 };

describe("encode gate", () => {
  test("a test laptop's numbers: two 1080p encodes at once, not five", () => {
    expect(encodeSlots({ ...small, cpus: 8 })).toBe(2);
    expect(encodeSlots({ ...small, cpus: 8, viewer: true })).toBe(1);
    expect(encodeSlots({ available: 0.5 * GB, total: 7.2 * GB, cpus: 8 })).toBe(1);
    expect(encodeSlots({ available: 28 * GB, total: 32 * GB, cpus: 4 })).toBe(2); // CPUs bound it too
    expect(encodeBytes(960 * 540)).toBe(ENCODE_MEMORY.floorBytes);
    expect(killedForMemory({ code: 137 })).toBe(true);
    expect(killedForMemory({ code: 1, stderr: "Invalid data found" })).toBe(false);
  });

  // a test laptop, 2026-12-11: with a preview open the gate allows one encode, and a ramp (its request waiting)
  // queued behind preview proxy fills. A waiting foreground encode goes before any background one.
  test("regression: a foreground encode goes before background proxy fills waiting for the one slot", async () => {
    const gate = new EncodeGate({ meminfo: async () => small, cpus: () => 8 });
    gate.noteViewer(); // the preview is open: one slot
    const order = [];
    let release;
    const first = gate.run(() => new Promise(r => { release = r; }), { background: true });
    await new Promise(r => setTimeout(r, 5));
    const fills = [1, 2, 3].map(i => gate.run(async () => { order.push(`proxy${i}`); }, { background: true }));
    await new Promise(r => setTimeout(r, 5));
    const ramp = gate.run(async () => { order.push("ramp"); });
    await new Promise(r => setTimeout(r, 5));
    release();
    await Promise.all([first, ...fills, ramp]);
    expect(order[0]).toBe("ramp");
    expect(order).toHaveLength(4);
    expect(gate.foregroundWaiting).toBe(0);
  });

  test("a kill by SIGTERM (a stop, not the OOM killer) is not read as memory", () => {
    expect(killedForMemory({ code: null, signal: "SIGTERM" })).toBe(false);
    expect(killedForMemory({ code: null, signal: "SIGKILL" })).toBe(true);
    expect(killedForMemory({ code: null })).toBe(true);
  });

  test("five proxies asked for at once run as many as memory holds", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "encode-gate-"));
    try {
      const gate = new EncodeGate({ meminfo: async () => small, cpus: () => 8 });
      const r = new OfflineRenderer({ ffmpeg: await stubFfmpeg(dir), isolate: false, encodeGate: gate });
      await Promise.all([1, 2, 3, 4, 5].map(i => r.makeProxy("in.mp4", path.join(dir, `p${i}.mp4`), facts)));
      expect(peak(await readFile(path.join(dir, "log"), "utf8"))).toBe(2);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("an encode killed for memory runs again one at a time, and so do the rest", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "encode-gate-"));
    try {
      const gate = new EncodeGate({ meminfo: async () => ({ total: 32 * GB, available: 30 * GB }), cpus: () => 8 });
      const r = new OfflineRenderer({ ffmpeg: await stubFfmpeg(dir, { failFirst: true }), isolate: false, encodeGate: gate });
      await r.makeProxy("in.mp4", path.join(dir, "first.mp4"), facts);
      expect(await gate.slots()).toBe(1);
      await Promise.all([1, 2, 3].map(i => r.makeProxy("in.mp4", path.join(dir, `p${i}.mp4`), facts)));
      const log = (await readFile(path.join(dir, "log"), "utf8")).trim().split("\n");
      expect(peak(log.slice(4).join("\n"))).toBe(1); // after the kill and its retry: one at a time
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});
