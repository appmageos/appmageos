// How many ffmpeg encodes run at once, decided by memory, not only by CPUs (2026-12-11: a draft build started five
// proxy encodes within a second, each about 650 MB on a 7.2 GB machine with the session running; the OOM killer took
// ffmpeg twice, the encodes started again at the same width, journald fell under memory pressure, sshd stopped
// answering and the machine rebooted). Every encode (OfflineRenderer.runFfmpeg) passes through one gate per process:
//
// - slots = how many encodes the memory the machine has free now holds, after a reserve for the desktop (and more
//   while a preview is being watched on the machine), at most half the CPUs, never under one;
// - an encode stopped by the kernel's OOM killer (or its unit's memory limit) drops the gate to one encode at a time
//   for a while, and it is not run again at the width that killed it.
import os from "node:os";
import { readFile } from "node:fs/promises";

const MiB = 2 ** 20, GiB = 2 ** 30;

export const ENCODE_MEMORY = Object.freeze({
  /** Measured on a test laptop (2026-12-11): a 1080p take decoded and encoded to a proxy, about 650 MB resident. */
  perEncodeBytes: 650 * MiB,
  /** The pixels that measure was for; a larger or smaller picture scales it (never under the floor). */
  perEncodePixels: 1920 * 1080,
  floorBytes: 256 * MiB,
  /** Left for the desktop and the session: this share of the memory, at least minReserveBytes. */
  reserveShare: 0.15,
  minReserveBytes: 1 * GiB,
  /** More left while a preview plays on this machine (WebKit decoding the proxies and the pages). */
  viewerBytes: 768 * MiB,
  viewerMs: 2 * 60_000,
  /** One encode at a time this long after an OOM kill. */
  afterOomMs: 10 * 60_000,
});

/** The memory one encode is expected to hold, for a picture of `pixels` (default: a 1080p take). */
export function encodeBytes(pixels = ENCODE_MEMORY.perEncodePixels) {
  return Math.max(ENCODE_MEMORY.floorBytes, Math.round(ENCODE_MEMORY.perEncodeBytes * pixels / ENCODE_MEMORY.perEncodePixels));
}

/**
 * How many encodes may run together: {available, total} bytes (MemAvailable, MemTotal), the CPUs, the bytes one
 * encode needs, whether a preview is being watched. At least 1.
 */
export function encodeSlots({ available, total, cpus, perEncode = encodeBytes(), viewer = false }) {
  const reserve = Math.max(ENCODE_MEMORY.minReserveBytes, total * ENCODE_MEMORY.reserveShare) + (viewer ? ENCODE_MEMORY.viewerBytes : 0);
  const byMemory = Math.floor((available - reserve) / perEncode);
  const byCpu = Math.max(1, Math.floor(cpus / 2));
  return Math.max(1, Math.min(byCpu, byMemory));
}

/** True when an encode's failure reads as the OOM killer or a memory limit (exit 137, SIGKILL, systemd's oom-kill). */
export function killedForMemory({ code, signal, stderr = "" } = {}) {
  return code === 137 || code === -9 || (code === null && (signal == null || signal === "SIGKILL")) || signal === "SIGKILL" || /oom|out of memory|memory\.max|code=killed|status=9\b|status=KILL/i.test(String(stderr));
}

export async function memInfo() {
  const text = await readFile("/proc/meminfo", "utf8").catch(() => "");
  const kb = name => Number(new RegExp(`^${name}:\\s+(\\d+)`, "m").exec(text)?.[1] ?? NaN) * 1024;
  const total = kb("MemTotal"), available = kb("MemAvailable");
  return { total: total > 0 ? total : os.totalmem(), available: available >= 0 ? available : os.freemem() };
}

export class EncodeGate {
  constructor({ meminfo = memInfo, cpus = () => os.availableParallelism?.() ?? os.cpus().length, now = () => Date.now(), log = null } = {}) {
    this.meminfo = meminfo;
    this.cpus = cpus;
    this.now = now;
    this.log = log;
    this.running = 0;
    this.waiting = [];
    this.foregroundWaiting = 0;
    this.oomAt = -Infinity;
    this.viewerAt = -Infinity;
    this.lastSlots = null;
  }

  /** A preview is being watched on this machine (its page asked for something): it gets a share for a while. */
  noteViewer() { this.viewerAt = this.now(); }

  /** How many encodes may run now. */
  async slots(pixels) {
    if (this.now() - this.oomAt < ENCODE_MEMORY.afterOomMs) return 1;
    const { available, total } = await this.meminfo();
    // MemAvailable is read as it is: an encode just started has not grown yet, so counting the running ones back in
    // would admit too many; one already grown is counted twice, which only errs toward fewer at once
    const n = encodeSlots({ available, total, cpus: this.cpus(), perEncode: encodeBytes(pixels), viewer: this.now() - this.viewerAt < ENCODE_MEMORY.viewerMs });
    this.lastSlots = n;
    return n;
  }

  /** The encode was killed for memory: one at a time from now on, for ENCODE_MEMORY.afterOomMs. */
  noteOom() {
    this.oomAt = this.now();
    this.log?.warn?.("an encode was stopped for memory; encodes run one at a time for a while");
  }

  /**
   * Runs `job` when a slot is free; `pixels` is the picture it decodes (for its memory). A `background` encode (a
   * preview proxy fill) takes a slot only when no foreground encode (one a request waits on: a ramp, a render, sound)
   * is waiting for one: with a preview open there is one slot, and a ramp queued behind proxy fills outlived
   * its request (a test laptop, 2026-12-11).
   */
  async run(job, { pixels, background = false } = {}) {
    let waited = false;
    try {
      for (;;) {
        const n = await this.slots(pixels);
        // no await between the check and taking the slot
        if (this.running < n && (!background || this.foregroundWaiting === 0)) { this.running++; break; }
        if (!background && !waited) { waited = true; this.foregroundWaiting++; }
        await new Promise(resolve => this.waiting.push(resolve));
      }
    } finally {
      if (waited) this.foregroundWaiting--;
    }
    try { return await job(); }
    finally {
      this.running--;
      const next = this.waiting.splice(0);
      for (const wake of next) wake();
    }
  }
}

/** The one gate of this process: every Studio encode on the machine's session goes through it. */
export const encodeGate = new EncodeGate();
