// Check 5, camera: the zoom stays at or under a cap (1.4 by default: more than that turns a 1080p screen recording
// soft and hides context), the cropped view holds the whole target (each highlighted target, and the window being
// shown when the take's window events are known), and the move is continuous: sampled frame by frame with the
// renderer's own easing, no frame jumps in zoom or position (a key repeated at the same time with another value,
// or a cut-like step inside one clip).
import { finding, r2, r3, sceneAt, takeLayers } from "../common.js";
import { sampleAt } from "../../render/Motion.js";
import { croppedWindows } from "../../engine/CameraPlanner.js";

// A jump: the framing changes by more than a cut-like step in one frame, or its speed changes abruptly (a move that
// starts or stops at full speed, a linear key after a still hold): per-frame change of speed over `kick`.
export const CAMERA_RULES = Object.freeze({ maxZoom: 1.4, jumpZoom: 0.12, jumpMove: 0.08, kick: 0.012, windowCut: 0.06 });

export const camera = {
  id: "camera",
  title: "Camera stays within the cap and keeps the target",
  run({ plan, state, events, options }) {
    const rules = { ...CAMERA_RULES, ...(options?.camera ?? {}) };
    const fps = plan.fps || 30;
    const findings = [];
    let clips = 0;
    const autoZoomed = new Set((state.presentation?.tracks ?? []).flatMap(t => (t.clips ?? []).filter(c => c.params?.autoZoom).map(c => c.id)));
    for (const tl of takeLayers(plan, state)) {
      const l = tl.layer;
      const keys = l.motion?.camera ?? [];
      if (!keys.length) continue;
      clips++;
      const base = { clip: l.clipId, scene: sceneAt(plan, l.at) };
      const peak = Math.max(...keys.map(k => k.zoom ?? 1));
      if (peak > rules.maxZoom + 1e-6) {
        const k = keys.find(x => (x.zoom ?? 1) === peak);
        findings.push(finding("fail", `camera zooms to ${peak}x (cap ${rules.maxZoom}x) in ${l.clipId}`, { ...base, at: l.at + (k?.t ?? 0), data: { zoom: peak, cap: rules.maxZoom } }));
      }
      // continuity: per-frame deltas with the renderer's easing
      const sorted = [...keys].sort((a, b) => a.t - b.t);
      for (let i = 1; i < sorted.length; i++) {
        const a = sorted[i - 1], b = sorted[i];
        if (Math.abs(b.t - a.t) < 1 / fps / 2 && ((a.zoom ?? 1) !== (b.zoom ?? 1) || a.x !== b.x || a.y !== b.y)) {
          findings.push(finding("fail", `camera jumps at ${r3(b.t)} s of ${l.clipId}: two keys at the same time with different framing`, { ...base, at: l.at + b.t }));
        }
      }
      let prev = null, vel = null, jumps = 0;
      const report = (t, msg) => { if (jumps++ < 3) findings.push(finding("fail", `camera ${msg} at ${r2(t)} s of ${l.clipId}`, { ...base, at: l.at + t })); };
      for (let f = 0; f <= Math.round(l.duration * fps); f++) {
        const t = f / fps;
        const c = { z: sampleAt(keys, k => k.zoom, t, 1), x: sampleAt(keys, k => k.x, t, 0.5), y: sampleAt(keys, k => k.y, t, 0.5) };
        if (prev) {
          const v = { z: c.z - prev.z, m: Math.hypot(c.x - prev.x, c.y - prev.y), x: c.x - prev.x, y: c.y - prev.y };
          if (Math.abs(v.z) > rules.jumpZoom || v.m > rules.jumpMove) report(t, `jumps between frames (zoom ${r3(prev.z)} -> ${r3(c.z)}, centre moves ${r3(v.m)})`);
          else if (vel && (Math.abs(v.z - vel.z) > rules.kick || Math.hypot(v.x - vel.x, v.y - vel.y) > rules.kick)) report(t, `starts or stops abruptly (speed changes by ${r3(Math.max(Math.abs(v.z - vel.z), Math.hypot(v.x - vel.x, v.y - vel.y)))} per frame)`);
          vel = v;
        }
        prev = c;
      }
      // the window being shown, from the take's window events (the reply card lives in it)
      const ev = events?.get?.(tl.asset?.id);
      const take = tl.take;
      const output = take?.outputs?.[0];
      if (ev?.length && output && !autoZoomed.has(l.clipId)) {
        for (const c of croppedWindows({ events: ev, clipIn: tl.from, duration: l.duration, output, camera: keys, threshold: rules.windowCut })) {
          findings.push(finding("fail", `the camera cuts off ${Math.round(c.cut * 100)}% of "${c.window}" (${c.side}) in ${l.clipId}`, { ...base, at: l.at + c.from, until: l.at + c.to }));
        }
      }
    }
    // highlighted targets through the camera are checked by the highlights check (its in-frame rule)
    return { findings, meta: { clips, maxZoom: rules.maxZoom, windowEvents: Boolean(events?.size) } };
  },
};
