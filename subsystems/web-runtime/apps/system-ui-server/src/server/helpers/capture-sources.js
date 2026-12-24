import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { childEnvironment } from "../../../../user-session-server/src/runtime-kit/ChildEnvironment.js";

/**
 * Every source the capture backend can record, in one shape, so the Screenshot recorder, Studio and
 * streaming name sources the same way. `spec` is what appmage-streamd takes: `--record-video <spec>` for screens,
 * windows and cameras, `--record-audio <spec>` for microphones and desktop audio.
 *
 *   { kind: "screen" | "window" | "camera" | "microphone" | "desktop-audio", id, label, spec, ...details }
 */

const run = (command, args, { execFileImpl = execFile, timeout = 3000 } = {}) => new Promise(resolve => {
  execFileImpl(command, args, { env: childEnvironment(), timeout, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => resolve(error ? null : String(stdout)));
});

export function screenSources(compositorState) {
  const seen = new Set();
  const list = [];
  for (const target of compositorState?.targets || []) {
    if (!target?.output || seen.has(target.output)) continue;
    seen.add(target.output);
    list.push({
      kind: "screen", id: `screen:${target.output}`, label: target.output, spec: `screen:${target.output}`,
      x: Number(target.layoutX) || 0, y: Number(target.layoutY) || 0,
      width: target.logicalWidth, height: target.logicalHeight, scale: target.scale
    });
  }
  return list;
}

/** Windows from the appmage-capture plugin; `identifier` is the ext-foreign-toplevel id the portal shares by. */
export function windowSources(captureWindows) {
  return (captureWindows?.windows || []).filter(w => w?.identifier).map(w => ({
    kind: "window", id: `window:${w.identifier}`, label: w.title || w.appId || "Window", spec: `window:${w.identifier}`,
    viewId: w.view, appId: w.appId || null, title: w.title || "", capturing: Boolean(w.capturing)
  }));
}

/**
 * V4L2 capture devices (webcams, capture cards). A camera usually exposes several /dev/video nodes; only the ones
 * whose sysfs `index` is 0 carry the picture, the others are metadata nodes.
 */
export async function v4l2Cameras({ sysfs = "/sys/class/video4linux", readdirImpl = readdir, readFileImpl = readFile } = {}) {
  let names = [];
  try { names = await readdirImpl(sysfs); } catch { return []; }
  const list = [];
  for (const name of names.filter(n => /^video\d+$/u.test(n)).sort((a, b) => Number(a.slice(5)) - Number(b.slice(5)))) {
    const read = file => readFileImpl(path.join(sysfs, name, file), "utf8").then(text => text.trim(), () => null);
    const index = await read("index");
    if (index !== null && index !== "0") continue;
    const label = (await read("name")) || name;
    list.push({ kind: "camera", id: `camera:/dev/${name}`, label, spec: `camera:/dev/${name}`, device: `/dev/${name}`, backend: "v4l2" });
  }
  return list;
}

/**
 * PipeWire camera nodes. WirePlumber only lets portal-approved clients open them, so a camera that also has a
 * /dev/video node is recorded through V4L2; these are for cameras PipeWire alone exposes (libcamera).
 */
export function pipewireCameras(dump) {
  if (!Array.isArray(dump)) return [];
  return dump.filter(o => o?.type === "PipeWire:Interface:Node" && o?.info?.props?.["media.class"] === "Video/Source"
    && o.info.props["media.role"] === "Camera").map(o => {
    const props = o.info.props;
    const name = props["node.name"];
    return {
      kind: "camera", id: `camera:pw:${name}`, label: props["node.description"] || props["node.nick"] || name,
      spec: `camera:pw:${name}`, backend: "pipewire", device: props["api.v4l2.path"] || props["object.path"] || null
    };
  }).filter(c => c.spec.length > 10 && !/\s|"|!/u.test(c.spec));
}

/** Microphones and desktop-audio monitors from `pactl -f json list sources` (PipeWire's pulse server). */
export function audioSources(pactlSources) {
  if (!Array.isArray(pactlSources)) return [];
  const list = [{ kind: "desktop-audio", id: "audio:desktop", label: "Desktop audio", spec: "desktop" },
    { kind: "microphone", id: "audio:mic", label: "Default microphone", spec: "mic" }];
  for (const source of pactlSources) {
    const name = source?.name;
    if (!name || /\s|"|!/u.test(name) || name.endsWith(".monitor")) continue;
    list.push({ kind: "microphone", id: `audio:mic:${name}`, label: source.description || name, spec: `mic:${name}` });
  }
  return list;
}

/** All sources. Each probe is independent: one failing (no camera stack, no audio server) leaves the others. */
export async function listCaptureSources({ compositor, execFileImpl = execFile, cameraOptions = {} } = {}) {
  const parse = text => { try { return text ? JSON.parse(text) : null; } catch { return null; } };
  const [state, windows, v4l2, pwDump, pactl] = await Promise.all([
    compositor ? Promise.resolve().then(() => compositor.getState() || compositor.refresh()).catch(() => null) : null,
    compositor ? compositor.call("appmage-capture/list-windows").catch(() => null) : null,
    v4l2Cameras(cameraOptions),
    run("pw-dump", [], { execFileImpl }).then(parse),
    run("pactl", ["-f", "json", "list", "sources"], { execFileImpl }).then(parse)
  ]);
  // A camera with a V4L2 node is listed once, as that node; PipeWire-only cameras follow.
  const v4l2Devices = new Set(v4l2.map(c => c.device));
  const cameras = [...v4l2, ...pipewireCameras(pwDump).filter(c => !v4l2Devices.has(c.device))];
  return {
    screens: screenSources(state),
    windows: windowSources(windows),
    cameras,
    audio: audioSources(pactl),
    windowCaptureAvailable: Boolean(windows && !windows.error)
  };
}
