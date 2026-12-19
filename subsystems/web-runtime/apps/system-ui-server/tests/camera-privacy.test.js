// The panel shows when a camera is in use and by which app: processes holding
// /dev/video* open, and streams PipeWire serves from a camera (resolved through its graph).
import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import CameraPrivacy, { cameraUsersFromPwDump, mergeCameraUsers, scanCameraHolders } from "../src/server/helpers/os-config/CameraPrivacy.js";

async function fakeSystem({ holders = [], devices = ["video0"] } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "camera-privacy-"));
  const proc = path.join(root, "proc");
  const dev = path.join(root, "dev");
  await mkdir(dev, { recursive: true });
  for (const name of devices) await writeFile(path.join(dev, name), "");
  for (const { pid, comm, target } of holders) {
    await mkdir(path.join(proc, String(pid), "fd"), { recursive: true });
    await writeFile(path.join(proc, String(pid), "comm"), `${comm}\n`);
    await symlink("/dev/null", path.join(proc, String(pid), "fd", "0"));
    await symlink(target, path.join(proc, String(pid), "fd", "7"));
  }
  return { root, proc, dev };
}

const graph = [
  { id: 40, type: "PipeWire:Interface:Node", info: { state: "running", props: { "media.class": "Video/Source", "device.api": "v4l2", "node.name": "v4l2_input.pci-0000_00_14.0-usb-0_1_1.0" } } },
  { id: 41, type: "PipeWire:Interface:Node", info: { state: "running", props: { "media.class": "Video/Source", "node.name": "xdpw_screencast" } } },
  { id: 60, type: "PipeWire:Interface:Client", info: { props: { "application.name": "Firefox", "application.process.id": 4242 } } },
  { id: 70, type: "PipeWire:Interface:Node", info: { state: "running", props: { "media.class": "Stream/Input/Video", "client.id": 60, "node.name": "firefox-cam" } } },
  { id: 71, type: "PipeWire:Interface:Node", info: { state: "running", props: { "media.class": "Stream/Input/Video", "application.name": "OBS", "node.name": "obs-screen" } } },
  { id: 90, type: "PipeWire:Interface:Link", info: { "output-node-id": 40, "input-node-id": 70, state: "active" } },
  { id: 91, type: "PipeWire:Interface:Link", info: { "output-node-id": 41, "input-node-id": 71, state: "active" } },
];

describe("camera-in-use indicator", () => {
  test("only streams linked to a camera count; a screen share is not the camera", () => {
    expect(cameraUsersFromPwDump(graph)).toEqual([{ app: "Firefox", pid: 4242, via: "pipewire" }]);
    expect(cameraUsersFromPwDump([])).toEqual([]);
  });

  test("processes holding /dev/video* are found; others are not", async () => {
    const sys = await fakeSystem({ holders: [{ pid: 12, comm: "cheese", target: "/dev/video0" }, { pid: 13, comm: "bash", target: "/dev/tty1" }] });
    try {
      expect(await scanCameraHolders({ procRoot: sys.proc })).toEqual([{ pid: 12, comm: "cheese" }]);
    } finally { await rm(sys.root, { recursive: true, force: true }); }
  });

  test("PipeWire holding the camera is resolved to its streams, and never hides use", () => {
    expect(mergeCameraUsers([{ pid: 5, comm: "pipewire" }], [{ app: "Firefox", pid: 4242, via: "pipewire" }])).toEqual([{ app: "Firefox", pid: 4242, via: "pipewire" }]);
    expect(mergeCameraUsers([{ pid: 5, comm: "pipewire" }], [])).toEqual([{ app: null, pid: null, via: "pipewire" }]);
    expect(mergeCameraUsers([], [])).toEqual([]);
  });

  test("the helper emits camera-privacy-changed on start and stop, once each", async () => {
    const sys = await fakeSystem({ holders: [{ pid: 12, comm: "cheese", target: "/dev/video0" }] });
    const events = [];
    const service = { appServer: { io: { emit: (name, event) => events.push([name, event]) } } };
    const helper = new CameraPrivacy(service, { autoStart: false, procRoot: sys.proc, devRoot: sys.dev, readGraph: async () => [] });
    try {
      await helper.refresh();
      await helper.refresh();
      expect(events).toHaveLength(1);
      expect(events[0]).toEqual(["camera-privacy-changed", { active: true, inUse: true, count: 1, users: [{ app: "cheese", pid: 12, via: "device" }] }]);
      expect(helper.getCameraInUse()).toBe(true);
      await rm(path.join(sys.proc, "12"), { recursive: true, force: true });
      await helper.refresh();
      expect(events[1][1]).toEqual({ active: false, inUse: false, count: 0, users: [] });
    } finally { helper.onDestroy(); await rm(sys.root, { recursive: true, force: true }); }
  });

  test("no camera device: nothing is scanned", async () => {
    const sys = await fakeSystem({ devices: [], holders: [{ pid: 12, comm: "cheese", target: "/dev/video0" }] });
    const helper = new CameraPrivacy({}, { autoStart: false, procRoot: sys.proc, devRoot: sys.dev });
    try {
      expect(await helper.refresh()).toEqual([]);
    } finally { helper.onDestroy(); await rm(sys.root, { recursive: true, force: true }); }
  });
});
