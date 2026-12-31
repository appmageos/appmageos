import fs from "node:fs";
import { open, stat, mkdir } from "node:fs/promises";
import { spawn } from "node:child_process";
import { childInput } from "../../../../user-session-server/src/runtime-kit/ChildInput.js";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function buildGrimArgs({ type, region, output = null, showCursor, filePath }) {
  const args = [];
  if (showCursor) args.push("-c");
  if (type !== "screen") {
    if (!region) throw Object.assign(new Error(`Screenshot region is required for ${type}`), { code: "SCREENSHOT_REGION_REQUIRED" });
    const x = Math.round(region.x);
    const y = Math.round(region.y);
    const width = Math.round(region.width);
    const height = Math.round(region.height);
    if (![x, y, width, height].every(Number.isSafeInteger) || width < 1 || height < 1) {
      throw Object.assign(new Error("Screenshot region is invalid"), { code: "SCREENSHOT_REGION_INVALID" });
    }
    args.push("-g", `${x},${y} ${width}x${height}`);
  } else if (output) {
    args.push("-o", output);
  }
  args.push(filePath);
  return args;
}

export function runScreenshotProcess(command, args, { env, stdinFile = null, timeoutMs = 15000 } = {}) {
  return new Promise(resolve => {
    const child = spawn(command, args, { env, stdio: ["pipe", "ignore", "pipe"] });
    let stderr = "";
    let settled = false;
    let input = null;
    let failureTimer = null;
    // a kill that throws must never become an uncaught exception in a timer or stream callback
    const kill = () => {
      try { child.kill("SIGKILL"); } catch { /* the process is already gone or cannot be signalled */ }
    };
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(failureTimer);
      try { input?.destroy(); } catch { /* already closed */ }
      resolve(result);
    };
    const timer = setTimeout(() => {
      kill();
      finish({ success: false, error: `${command} timed out` });
    }, timeoutMs);
    child.stderr.on("data", chunk => { stderr = `${stderr}${chunk}`.slice(-2048); });
    childInput(child, error => finish({ success: false, error: error.message }));
    child.on("error", error => finish({ success: false, error: error.message }));
    // The process's own exit is the completion signal. `close` also waits for every inherited stdio pipe, and wl-copy
    // forks a background selection owner that keeps stderr open for as long as the clipboard content lives, which made a
    // clipboard copy look like a 15 second timeout.
    child.on("exit", code => {
      if (code === 0) return finish({ success: true, error: null });
      failureTimer = setTimeout(() => finish({ success: false, error: stderr.trim() || `${command} exited ${code}` }), 150);
    });
    child.on("close", code => finish({ success: code === 0, error: code === 0 ? null : (stderr.trim() || `${command} exited ${code}`) }));
    if (stdinFile) {
      input = fs.createReadStream(stdinFile);
      input.on("error", error => {
        kill();
        finish({ success: false, error: error.message });
      });
      input.pipe(childInput(child));
    } else {
      childInput(child).end();
    }
  });
}

export async function verifyPngFile(filePath) {
  const metadata = await stat(filePath);
  if (!metadata.isFile() || metadata.size < 33) {
    throw Object.assign(new Error("Screenshot output is not a regular PNG file"), { code: "SCREENSHOT_VERIFY_FAILED" });
  }
  const handle = await open(filePath, "r");
  try {
    const header = Buffer.alloc(33);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    if (bytesRead !== header.length || !header.subarray(0, 8).equals(PNG_SIGNATURE)) {
      throw Object.assign(new Error("Screenshot output has an invalid PNG signature"), { code: "SCREENSHOT_VERIFY_FAILED" });
    }
    if (header.toString("ascii", 12, 16) !== "IHDR") {
      throw Object.assign(new Error("Screenshot output has no PNG header chunk"), { code: "SCREENSHOT_VERIFY_FAILED" });
    }
    const width = header.readUInt32BE(16);
    const height = header.readUInt32BE(20);
    if (!(width > 0 && height > 0)) {
      throw Object.assign(new Error("Screenshot output has empty dimensions"), { code: "SCREENSHOT_VERIFY_FAILED" });
    }
    return { bytes: metadata.size, width, height };
  } finally {
    await handle.close();
  }
}

/** Honest logical-vs-pixel report: scale is only claimed when exactly one enabled output defines it. */
export function describeCaptureGeometry({ region, pixelWidth, pixelHeight, displays }) {
  const outputs = Array.isArray(displays) ? displays.filter(display => display?.enabled !== false) : [];
  const single = outputs.length === 1 && Number.isFinite(Number(outputs[0].scale)) ? Number(outputs[0].scale) : null;
  return {
    logicalRegion: region ? { x: region.x, y: region.y, width: region.width, height: region.height } : null,
    pixel: { width: pixelWidth, height: pixelHeight },
    scale: single,
    scaleSource: single === null ? (outputs.length > 1 ? "multi-output-unresolved" : "unavailable") : "single-output"
  };
}

export async function ensureOwnedOutputDirectory(directory) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
}
