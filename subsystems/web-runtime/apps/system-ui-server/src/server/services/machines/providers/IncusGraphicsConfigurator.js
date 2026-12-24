import { Logger, childEnvironment } from "../../../../../../user-session-server/src/runtime-kit/index.js";
import { access, realpath } from "node:fs/promises";
import { basename } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const STABLE_VIRGL_DRM_DRIVERS = new Set(["amdgpu", "i915", "xe"]);

/**
 * IncusGraphicsConfigurator — Decoupled GPU & Display Policy Engine
 *
 * Implements capability-aware display configuration:
 * 1. Safe software-display fallback (default virtio-vga without raw QEMU overrides).
 * 2. Native Incus GPU configuration where supported.
 * 3. Dedicated policy for virgl 3D acceleration where host hardware and image require it.
 */
export class IncusGraphicsConfigurator {
  constructor() {
    this.log = Logger.getLogger("incus-graphics-configurator");
  }

  async detectHostRenderNode() {
    const candidates = ["/dev/dri/renderD129", "/dev/dri/renderD128"];
    for (const node of candidates) {
      try {
        await access(node);
        return node;
      } catch {
        // Continue probing
      }
    }
    return null;
  }

  async detectRenderNodeDriver(renderNode) {
    const nodeName = basename(renderNode);
    if (!/^renderD\d+$/.test(nodeName)) return null;
    try {
      return basename(await realpath(`/sys/class/drm/${nodeName}/device/driver`));
    } catch (error) {
      this.log.warn(`Unable to identify DRM driver for ${renderNode}: ${error.message}`);
      return null;
    }
  }

  async supportsQemuDisplayBackend(backend) {
    try {
      const { stdout = "", stderr = "" } = await execFileAsync(
        "qemu-system-x86_64",
        ["-display", "help"],
        { env: childEnvironment(), timeout: 3000, maxBuffer: 64 * 1024 }
      );
      return `${stdout}\n${stderr}`.split(/\s+/).includes(backend);
    } catch (error) {
      this.log.warn(`Unable to inspect QEMU display backends: ${error.message}`);
      return false;
    }
  }

  /**
   * Apply display and GPU configuration to an Incus VM spec.
   * @param {Object} instanceConfig Current config object
   * @param {Object} devices Current devices object
   * @param {Object} gpuSpec { type: "none" | "software" | "virgl" | "passthrough", rendernode }
   * @param {boolean} isAppMageOS True if the guest OS is AppMageOS
   */
  async configureVmGraphics(instanceConfig, devices, gpuSpec = {}, isAppMageOS = false) {
    const result = await this.configureDisplay(instanceConfig, devices, gpuSpec, isAppMageOS);
    if (!isAppMageOS || gpuSpec.type === "none") return result;
    // The clipboard agent uses Xwayland geometry, which is not necessarily
    // Wayfire's scanout geometry. Keep clipboard support, but route absolute
    // input through QEMU's tablet instead of the agent's uinput device.
    let raw = (result.config["raw.qemu.conf"] || "").trimEnd() + "\n";
    const section = /(^\s*\[spice\][^\S\r\n]*\r?\n)([\s\S]*?)(?=^\s*\[|(?![\s\S]))/m;
    if (section.test(raw)) {
      raw = raw.replace(section, (_, header, body) =>
        `${header}${body.replace(/^\s*agent-mouse\s*=.*(?:\r?\n|$)/gm, '').trimEnd()}\nagent-mouse = "off"\n`);
    } else {
      raw = `${raw}\n[spice]\nagent-mouse = "off"\n`;
    }
    return { ...result, config: { ...result.config, "raw.qemu.conf": raw } };
  }

  async configureDisplay(instanceConfig, devices, gpuSpec = {}, isAppMageOS = false) {
    const requestedType = gpuSpec.type || (isAppMageOS ? "virgl" : "software");

    // Headless mode
    if (requestedType === "none") {
      this.log.debug("Configuring headless VM (no display/GPU)");
      return { config: instanceConfig, devices };
    }

    // Safe Software-Only Fallback (Default for non-accelerated VMs)
    if (requestedType === "software") {
      this.log.debug("Configuring standard software display (native Incus virtio-vga)");
      // Native Incus default virtio-vga requires no raw QEMU overrides
      return { config: instanceConfig, devices };
    }

    // Virgl Hardware-Accelerated 3D Display Policy
    if (requestedType === "virgl") {
      const renderNode = gpuSpec.rendernode || await this.detectHostRenderNode();

      if (!renderNode) {
        this.log.warn("Hardware 3D virgl requested, but no DRM render node found. Falling back to software display.");
        return { config: instanceConfig, devices };
      }

      const renderDriver = await this.detectRenderNodeDriver(renderNode);
      if (!STABLE_VIRGL_DRM_DRIVERS.has(renderDriver)) {
        this.log.warn(
          `Virgl is not qualified on DRM driver ${renderDriver || "unknown"}; ` +
          "falling back to the SPICE-compatible software framebuffer."
        );
        return { config: instanceConfig, devices };
      }

      if (!await this.supportsQemuDisplayBackend("egl-headless")) {
        this.log.warn("QEMU has no egl-headless backend; falling back to the SPICE-compatible software framebuffer.");
        return { config: instanceConfig, devices };
      }

      this.log.info(`Enabling virgl 3D acceleration using ${renderDriver} render node ${renderNode}`);

      // Keep SPICE on its primary framebuffer path so streamd can consume it;
      // egl-headless renders virgl scanout on the host render node.
      if (!/^\/dev\/dri\/renderD\d+$/.test(renderNode)) {
        throw new Error("Invalid DRM render node");
      }
      // Do not silently override an operator's existing display policy.
      if (/(?:^|\s)-display(?:\s|=)/.test(instanceConfig["raw.qemu"] || "") ||
          /^\s*\[(?:spice|device\s+"qemu_gpu")\]/m.test(instanceConfig["raw.qemu.conf"] || "")) {
        throw new Error("Virgl display policy conflicts with existing raw QEMU display configuration");
      }
      // egl-headless explicitly supports 2D listeners by reading GL scanout
      // back into the console surface. SPICE GL must remain off: streamd does
      // not import SPICE DMA-BUF scanout. This is GPU rendering, not zero-copy.
      const qemuGlConf = [
        '[device "qemu_gpu"]',
        'driver = "virtio-vga-gl"',
        '',
        '[spice]',
        'gl = "off"',
        ''
      ].join("\n");

      return {
        config: {
          ...instanceConfig,
          "raw.qemu": [instanceConfig["raw.qemu"], `-display egl-headless,rendernode=${renderNode}`].filter(Boolean).join(" "),
          "raw.qemu.conf": [instanceConfig["raw.qemu.conf"], qemuGlConf].filter(Boolean).join("\n")
        },
        devices
      };
    }

    // Direct PCI Passthrough Mode
    if (requestedType === "passthrough" && gpuSpec.pciAddress) {
      this.log.info(`Configuring dedicated PCI GPU passthrough for ${gpuSpec.pciAddress}`);
      return {
        config: instanceConfig,
        devices: {
          ...devices,
          gpu0: {
            type: "gpu",
            pci: gpuSpec.pciAddress
          }
        }
      };
    }

    return { config: instanceConfig, devices };
  }
}
