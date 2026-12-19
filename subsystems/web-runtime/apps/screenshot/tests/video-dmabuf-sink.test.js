// Screen recordings (H.264) played back blank on virtual GPUs. WebKit's GStreamer
// DMA-BUF video sink hands avdec_h264 frames to the GPU as DMA-BUFs, which virtio/virgl cannot
// import. The per-login decision turns that sink off on virtual GPUs only and keeps the
// zero-copy path (explicit 0) on physical GPUs.
import { test } from "bun:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const ROOT = path.resolve(import.meta.dirname, "../../../../..");
const PREPARE = path.join(ROOT, "mkosi.extra/usr/lib/appmage/appmage-compositor-prepare");
const run = promisify(execFile);

async function decide(driver) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "drm-"));
  try {
    const drivers = path.join(dir, "drivers", driver);
    await mkdir(drivers, { recursive: true });
    await mkdir(path.join(dir, "drm", "card0", "device"), { recursive: true });
    await symlink(drivers, path.join(dir, "drm", "card0", "device", "driver"));
    const { stdout } = await run("bash", [PREPARE], { env: { PATH: process.env.PATH, APPMAGE_DRM_ROOT: path.join(dir, "drm") } });
    return Object.fromEntries(stdout.trim().split("\n").filter((line) => line.includes("=")).map((line) => line.split("=")));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("a virtual GPU turns WebKit's DMA-BUF video sink off", async () => {
  for (const driver of ["virtio-pci", "virtio_gpu", "qxl", "bochs-drm", "vmwgfx", "simple-framebuffer"]) {
    assert.equal((await decide(driver)).WEBKIT_GST_DMABUF_SINK_DISABLED, "1", driver);
  }
});

test("a physical GPU keeps the zero-copy sink, with an explicit 0", async () => {
  for (const driver of ["amdgpu", "i915", "xe", "nouveau"]) {
    assert.equal((await decide(driver)).WEBKIT_GST_DMABUF_SINK_DISABLED, "0", driver);
  }
});

test("every session start exports the decision explicitly (never leaves a stale value)", async () => {
  for (const script of ["appmage-start-session", "appmage-live-session"]) {
    const text = await readFile(path.join(ROOT, "mkosi.extra/usr/local/bin", script), "utf8");
    assert.match(text, /grep '\^WEBKIT_GST_DMABUF_SINK_DISABLED='/, script);
    assert.match(text, /\|\| video_env="WEBKIT_GST_DMABUF_SINK_DISABLED=0"/, script);
    assert.match(text, /systemctl --user set-environment "\$video_env"/, script);
  }
});
