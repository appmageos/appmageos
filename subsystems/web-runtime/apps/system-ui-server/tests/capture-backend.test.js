import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { CompositorSession } from "../src/server/helpers/compositor-session.js";
import { screenSources, windowSources, v4l2Cameras, pipewireCameras, audioSources } from "../src/server/helpers/capture-sources.js";
import DesktopWindowRpc, { matchCompositorView } from "../src/server/rpc/DesktopWindowRpc.js";

const frame = value => { const p = Buffer.from(JSON.stringify(value)); const h = Buffer.alloc(4); h.writeUInt32LE(p.length); return Buffer.concat([h, p]); };

test("compositor session keeps one connection, answers in order and separates events", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wf-ipc-"));
  const sock = path.join(dir, "wayfire.socket");
  let connections = 0;
  const server = net.createServer(client => {
    connections += 1;
    let buf = Buffer.alloc(0);
    client.on("data", chunk => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32LE(0)) {
        const msg = JSON.parse(buf.subarray(4, 4 + buf.readUInt32LE(0)).toString());
        buf = buf.subarray(4 + buf.readUInt32LE(0));
        client.write(frame({ event: "appmage/view#", change: "geometry" }));
        client.write(msg.method === "bad" ? frame({ error: "no such method" }) : frame({ result: "ok", echo: msg.data.n }));
      }
    });
  });
  await new Promise(resolve => server.listen(sock, resolve));
  const session = new CompositorSession({ resolveSocketPath: async () => sock });
  const events = [];
  session.on("event", e => events.push(e.event));
  try {
    const [a, b] = await Promise.all([session.request("x", { n: 1 }), session.request("y", { n: 2 })]);
    assert.deepEqual([a.echo, b.echo], [1, 2]);
    await assert.rejects(session.request("bad"), /no such method/u);
    assert.equal(connections, 1);
    assert.equal(events.length, 3);
    const closed = new Promise(resolve => session.once("closed", resolve));
    session.close();
    await closed;
    assert.equal(session.connected, false);
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("capture sources map screens, windows, cameras and audio to recorder specs", async () => {
  const screens = screenSources({ targets: [{ output: "eDP-1", logicalWidth: 1920, logicalHeight: 1080, layoutX: 0 }, { output: "eDP-1" }] });
  assert.deepEqual(screens.map(s => s.spec), ["screen:eDP-1"]);
  assert.deepEqual(windowSources({ windows: [{ view: 7, identifier: "abc", title: "Files", appId: "org.x" }, { view: 8 }] }).map(w => [w.spec, w.viewId]), [["window:abc", 7]]);

  const sysfs = await mkdtemp(path.join(os.tmpdir(), "v4l-"));
  try {
    for (const [name, index, label] of [["video0", "0", "Integrated Camera"], ["video1", "1", "Integrated Camera"], ["video2", "0", "USB Capture"]]) {
      await mkdir(path.join(sysfs, name));
      await writeFile(path.join(sysfs, name, "index"), `${index}\n`);
      await writeFile(path.join(sysfs, name, "name"), `${label}\n`);
    }
    const cams = await v4l2Cameras({ sysfs });
    assert.deepEqual(cams.map(c => [c.spec, c.label]), [["camera:/dev/video0", "Integrated Camera"], ["camera:/dev/video2", "USB Capture"]]);
  } finally { await rm(sysfs, { recursive: true, force: true }); }

  const pw = pipewireCameras([
    { type: "PipeWire:Interface:Node", info: { props: { "media.class": "Video/Source", "media.role": "Camera", "node.name": "v4l2_input.cam", "node.description": "Webcam", "api.v4l2.path": "/dev/video0" } } },
    { type: "PipeWire:Interface:Node", info: { props: { "media.class": "Video/Source", "node.name": "xdpw_stream" } } }
  ]);
  assert.deepEqual(pw.map(c => [c.spec, c.device]), [["camera:pw:v4l2_input.cam", "/dev/video0"]]);

  const audio = audioSources([{ name: "alsa_input.usb", description: "USB Mic" }, { name: "alsa_output.x.monitor" }, { name: "bad name" }]);
  assert.deepEqual(audio.map(a => a.spec), ["desktop", "mic", "mic:alsa_input.usb"]);
});

test("compositor view matching prefers id, then a unique title, then the nth window of the app", () => {
  const views = [{ id: 1, appId: "org.files", title: "Home" }, { id: 2, appId: "org.files", title: "Docs" }, { id: 3, appId: "term", title: "Home" }];
  assert.equal(matchCompositorView(views, { viewId: 3 }).id, 3);
  assert.equal(matchCompositorView(views, { appId: "org.files", title: "Docs" }).id, 2);
  assert.equal(matchCompositorView(views, { appId: "org.files", title: "Gone", index: 1 }).id, 2);
  assert.equal(matchCompositorView(views, { appId: "nope" }), null);
  const shell = [{ id: 44, appId: "com.appmage.shell.desktop", title: "Calculator | singleton-org.appmage.Calculator - AppMageOS - org.appmage.Calculator" }];
  assert.equal(matchCompositorView(shell, { appId: "org.appmage.Calculator", title: "Calculator" }).id, 44, "in-shell app windows match by title suffix");
});

test("identically titled windows pair with views by creation order, whatever order the views are listed in", () => {
  const views = [
    { id: 41, appId: "com.appmage.shell.desktop", title: "Files - AppMageOS - org.appmage.Files" },
    { id: 17, appId: "com.appmage.shell.desktop", title: "Files - AppMageOS - org.appmage.Files" },
    { id: 29, appId: "com.appmage.shell.desktop", title: "Files - AppMageOS - org.appmage.Files" }
  ];
  const ids = [0, 1, 2].map(index => matchCompositorView(views, { appId: "org.appmage.Files", title: "Files", index }).id);
  assert.deepEqual(ids, [17, 29, 41]);
  const mixed = [{ id: 9, appId: "org.term", title: "b" }, { id: 3, appId: "org.term", title: "a" }];
  assert.equal(matchCompositorView(mixed, { appId: "org.term", title: "zz", appIndex: 1 }).id, 9);
});

test("setPreviewMirror reports a mirror the compositor refused as a failure (2026-12-16)", async () => {
  const compositor = {
    listViews: async () => [{ id: 5, appId: "org.files", title: "Docs", width: 1082, height: 722 }],
    setMirror: async () => ({ error: "view not found or not mapped" })
  };
  const rpc = Object.create(DesktopWindowRpc.prototype);
  rpc.appServer = { getService: async () => compositor };
  const rect = { x: 1, y: 2, width: 300, height: 200 };
  const refused = await rpc.setPreviewMirror({ id: "overview:win:5:", viewId: 5, rect });
  assert.equal(refused.success, false);
  assert.equal(refused.code, "COMPOSITOR_REFUSED");
  const workspace = await rpc.setPreviewMirror({ id: "overview:ws:1:", workspace: { x: 1, y: 0 }, windowsOnly: true, rect });
  assert.equal(workspace.success, false);
});

test("setPreviewMirror measures a window without a rect and never mirrors when only measuring", async () => {
  const calls = [];
  const compositor = {
    listViews: async () => [{ id: 5, appId: "org.files", title: "Docs", width: 1082, height: 722 }],
    setMirror: async args => { calls.push(args); return { ok: true }; }
  };
  const rpc = Object.create(DesktopWindowRpc.prototype);
  rpc.appServer = { getService: async () => compositor };
  const measured = await rpc.setPreviewMirror({ id: "window-preview:0", appId: "org.files", title: "Docs", measureOnly: true });
  assert.deepEqual(measured, { success: true, viewId: 5, size: { width: 1082, height: 722 } });
  assert.equal(calls.length, 0);
  assert.equal((await rpc.setPreviewMirror({ id: "window-preview:0", appId: "org.files" })).code, "INVALID_COMMAND_INPUT");
  const shown = await rpc.setPreviewMirror({ id: "window-preview:0", appId: "org.files", rect: { x: 1, y: 2, width: 300, height: 200 } });
  assert.equal(shown.success, true);
  assert.deepEqual(calls[0].rect, { x: 1, y: 2, width: 300, height: 200 });
});
