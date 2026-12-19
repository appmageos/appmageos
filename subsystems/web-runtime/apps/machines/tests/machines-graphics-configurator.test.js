import { test, expect, describe } from "bun:test";
import { IncusGraphicsConfigurator, IncusProvider } from "@appmage/app-sdk/compute";

describe("IncusGraphicsConfigurator (Decoupled Graphics & Display Policy)", () => {
  const configurator = new IncusGraphicsConfigurator();
  configurator.supportsQemuDisplayBackend = async () => true;
  configurator.detectRenderNodeDriver = async () => "amdgpu";

  test("1. Mode 'none' configures headless VM with no display", async () => {
    const res = await configurator.configureVmGraphics({}, {}, { type: "none" }, false);
    expect(res.config["raw.qemu.conf"]).toBeUndefined();
    expect(res.devices.gpu0).toBeUndefined();
  });

  test("2. Mode 'software' retains safe default display without raw QEMU overrides", async () => {
    const res = await configurator.configureVmGraphics({}, {}, { type: "software" }, false);
    expect(res.config["raw.qemu.conf"]).toBeUndefined();
  });

  test("3. Virgl uses egl-headless readback with SPICE GL disabled", async () => {
    const res = await configurator.configureVmGraphics(
      {},
      {},
      { type: "virgl", rendernode: "/dev/dri/renderD129" },
      true
    );
    expect(res.config["raw.qemu.conf"]).toContain('driver = "virtio-vga-gl"');
    expect(res.config["raw.qemu.conf"]).toContain('gl = "off"');
    expect(res.config["raw.qemu.conf"]).toContain('agent-mouse = "off"');
    expect(res.config["raw.qemu.conf"].match(/\[spice\]/g)).toHaveLength(1);
    expect(res.config["raw.qemu"]).toContain('-display egl-headless,rendernode=/dev/dri/renderD129');
  });

  test("4. Mode 'passthrough' attaches PCI GPU device", async () => {
    const res = await configurator.configureVmGraphics(
      {},
      {},
      { type: "passthrough", pciAddress: "0000:01:00.0" },
      false
    );
    expect(res.devices.gpu0).toBeDefined();
    expect(res.devices.gpu0.type).toBe("gpu");
    expect(res.devices.gpu0.pci).toBe("0000:01:00.0");
  });

  test("Preserves unrelated overrides and rejects conflicting display policy", async () => {
    const config = { "raw.qemu": "-audiodev spice,id=audio", "raw.qemu.conf": '[machine]\nusb = "on"' };
    const gpu = { type: "virgl", rendernode: "/dev/dri/renderD128" };
    const result = await configurator.configureVmGraphics(config, {}, gpu, true);
    expect(result.config["raw.qemu"]).toContain(config["raw.qemu"]);
    expect(result.config["raw.qemu.conf"]).toContain(config["raw.qemu.conf"]);
    await expect(configurator.configureVmGraphics({ "raw.qemu": "-display none" }, {}, gpu, true)).rejects.toThrow("conflicts");
    await expect(configurator.configureVmGraphics({}, {}, { ...gpu, rendernode: '/tmp/not-a-render-node' }, true)).rejects.toThrow("Invalid DRM");
  });

  test("Missing EGL backend retains software fallback", async () => {
    const fallback = new IncusGraphicsConfigurator();
    fallback.supportsQemuDisplayBackend = async () => false;
    fallback.detectRenderNodeDriver = async () => "amdgpu";
    const config = { "limits.cpu": "2" };
    const result = await fallback.configureVmGraphics(config, {}, { type: "virgl", rendernode: "/dev/dri/renderD128" }, true);
    expect(result.config["limits.cpu"]).toBe("2");
    expect(result.config["raw.qemu"]).toBeUndefined();
    expect(result.config["raw.qemu.conf"]).toContain('agent-mouse = "off"');
  });

  test("Unqualified DRM drivers use the crash-safe software fallback", async () => {
    for (const driver of ["nouveau", null]) {
      const fallback = new IncusGraphicsConfigurator();
      fallback.supportsQemuDisplayBackend = async () => true;
      fallback.detectRenderNodeDriver = async () => driver;
      const result = await fallback.configureVmGraphics(
        {}, {}, { type: "virgl", rendernode: "/dev/dri/renderD128" }, true
      );
      expect(result.config["raw.qemu"]).toBeUndefined();
      expect(result.config["raw.qemu.conf"]).toContain('agent-mouse = "off"');
      expect(result.config["raw.qemu.conf"]).not.toContain("virtio-vga-gl");
    }
  });

  test("AppMageOS software display uses tablet input without losing SPICE options", async () => {
    const config = { "raw.qemu.conf": '[spice]\ngl = "off"\nagent-mouse = "on"\n[machine]\nusb = "on"' };
    const result = await configurator.configureVmGraphics(config, {}, { type: "software" }, true);
    const repeated = await configurator.configureVmGraphics(result.config, {}, { type: "software" }, true);
    expect(repeated.config).toEqual(result.config);
    expect(result.config["raw.qemu.conf"]).toContain('gl = "off"');
    expect(result.config["raw.qemu.conf"]).toContain('[machine]\nusb = "on"');
    expect(result.config["raw.qemu.conf"].match(/agent-mouse/g)).toHaveLength(1);
    expect(result.config["raw.qemu.conf"]).not.toContain('agent-mouse = "on"');
  });
});

test("AppMageOS VM relies on Incus' single SPICE audio device", async () => {
  const provider = new IncusProvider();
  let created;
  provider.graphicsConfigurator.configureVmGraphics = async (config, devices) => ({ config, devices });
  provider._request = async (method, path, body) => {
    if (method === "POST") created = body;
    return {};
  };
  provider.getInstance = async () => ({ status: "created" });

  await provider.createInstance({
    name: "am-try-audio-test",
    runtimeType: "incus-vm",
    source: { type: "local", alias: "appmageos" }
  });

  expect(created.type).toBe("virtual-machine");
  expect(created.config["raw.qemu"] || "").not.toContain("audiodev");
  expect(created.config["raw.qemu"] || "").not.toContain("hda-duplex");
});
