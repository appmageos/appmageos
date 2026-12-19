// Images drew as their dark background until hover. WebKitGTK 2.53.1+ batches four
// or more raster images (8-512 px) painted in one tile into a GPU atlas. With GBM it fills that
// atlas by CPU-mapping a linear DMA-BUF (SkiaGPUAtlas::uploadImages). On virtio-gpu/virgl those
// CPU writes never reach the host texture, so a row of icons, favicons or product logos draws
// as its background; hovering gives one element its own layer (one image, no atlas) and it
// appears. Virtual GPUs therefore get WEBKIT_DISABLE_DMABUF_ATLAS=1 (WebKit uploads the atlas
// through GL instead); physical GPUs keep the DMA-BUF atlas with an explicit 0.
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

test("a virtual GPU turns WebKit's DMA-BUF image atlas off", async () => {
  for (const driver of ["virtio-pci", "virtio_gpu", "qxl", "bochs-drm", "vmwgfx", "simple-framebuffer"]) {
    assert.equal((await decide(driver)).WEBKIT_DISABLE_DMABUF_ATLAS, "1", driver);
  }
});

test("a physical GPU keeps the DMA-BUF image atlas, with an explicit 0", async () => {
  for (const driver of ["amdgpu", "i915", "xe", "nouveau"]) {
    assert.equal((await decide(driver)).WEBKIT_DISABLE_DMABUF_ATLAS, "0", driver);
  }
});

test("every session start exports the atlas decision explicitly (never leaves a stale value)", async () => {
  for (const script of ["appmage-start-session", "appmage-live-session"]) {
    const text = await readFile(path.join(ROOT, "mkosi.extra/usr/local/bin", script), "utf8");
    assert.match(text, /grep '\^WEBKIT_DISABLE_DMABUF_ATLAS='/, script);
    assert.match(text, /\|\| atlas_env="WEBKIT_DISABLE_DMABUF_ATLAS=0"/, script);
    assert.match(text, /systemctl --user set-environment "\$atlas_env"/, script);
  }
});
