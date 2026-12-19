// Check 6, take metadata: every take on the timeline was recorded in the look its scene asks for. The take's own
// record (take.look, or the look note the look step writes into the take) is compared with the expected look
// (theme, accent, desktop style, background) the caller gives per take or for the whole document; the background
// must be in the look catalogue and meet its contrast floor for the take's colour mode. A take with no recorded
// look fails: nothing proves what it was recorded in.
// UI epoch (looks.epoch, from the showcase manifest's uiEpoch): a take recorded before the UI changed (its build
// is older than epoch.commit, or it started before epoch.at) fails wherever the clip's camera shows the changed part
// of the screen (epoch.panel: [x, y, w, h] shares), with the cheapest fix named (the orb moved
// into the panel, and an older take shows the old panel).
import { finding, sceneAt, takeLayers } from "../common.js";
import { takeLook } from "./highlights.js";

const KEYS = ["theme", "accent", "style", "uiFontSize"];
const base = p => String(p ?? "").split("/").pop();

/** Whether a catalogue entry meets the floor for a mode ("both" = light and dark). Same rule as look-catalogue.mjs. */
export function suits(entry, mode, floors) {
  if (mode === "both") return suits(entry, "light", floors) && suits(entry, "dark", floors);
  const c = entry?.contrast?.[mode], f = floors?.[mode];
  if (!c || !f) return false;
  return c.ratio >= f.ratio && (f.maxLow === undefined || c.low <= f.maxLow);
}

/** The part of the recording a camera key shows ([x0, y0, x1, y1] shares); no key = the whole frame. */
export function cameraWindow({ zoom = 1, x = 0.5, y = 0.5 } = {}) {
  const half = 0.5 / (zoom || 1);
  return [x - half, y - half, x + half, y + half];
}

/** Whether any camera key of a clip (none = the whole frame) shows any of the regions ([x, y, w, h] shares). */
export function showsRegion(keys, regions) {
  const views = (keys?.length ? keys : [{}]).map(cameraWindow);
  return regions.some(([rx, ry, rw, rh]) => views.some(([x0, y0, x1, y1]) => x0 < rx + rw && x1 > rx && y0 < ry + rh && y1 > ry));
}

/** The cheapest fix for a clip showing the panel: a crop when it has no camera and the panel is a top strip, else a retake. */
export function epochFix(keys, regions) {
  const top = regions.length && regions.every(([, ry]) => ry <= 0.001) ? Math.max(...regions.map(([, ry, , rh]) => ry + rh)) : null;
  if (top !== null && top < 0.2 && !keys?.length) {
    const zoom = Math.ceil((1 / (1 - top - 0.005)) * 100) / 100, y = Math.round((1 - 0.5 / zoom) * 1000) / 1000;
    return `reframe: crop it below the panel (camera [{"t": 0, "zoom": ${zoom}, "x": 0.5, "y": ${y}}])`;
  }
  return top !== null ? `retake, or move every camera key's view below y ${top}` : "retake";
}

/** The epoch findings for the take layers: an older take that shows the changed region fails. */
export function epochFindings(plan, state, epoch) {
  const findings = [];
  if (!epoch?.panel?.length) return findings;
  for (const tl of takeLayers(plan, state)) {
    const root = tl.asset?.derivation?.dependsOn?.[0] ?? tl.asset?.id;
    const info = epoch.takes?.[root] ?? epoch.takes?.[tl.asset?.id];
    if (!info || info.current) continue;
    const keys = tl.layer.motion?.camera ?? [];
    if (!showsRegion(keys, epoch.panel)) continue;
    findings.push(finding("fail", `take "${root}" (recorded ${info.startedAt ?? "at an unknown time"}${info.commit ? `, build ${String(info.commit).slice(0, 8)}` : ""}) predates the UI epoch ${String(epoch.commit ?? epoch.at).slice(0, 10)}${epoch.why ? ` (${epoch.why})` : ""} and ${tl.layer.clipId} shows the panel: ${epochFix(keys, epoch.panel)}`,
      { at: tl.at, clip: tl.layer.clipId, scene: sceneAt(plan, tl.at), data: { take: root, epoch: epoch.commit ?? epoch.at } }));
  }
  return findings;
}

export const look = {
  id: "look",
  title: "Takes are in the scene's look",
  run({ plan, state, looks, catalogue }) {
    const findings = epochFindings(plan, state, looks?.epoch);
    const seen = new Set();
    let checked = 0;
    for (const tl of takeLayers(plan, state)) {
      // a derived take (a speed ramp) is checked as the recording it was made from
      const root = tl.asset?.derivation?.dependsOn?.[0] ?? tl.asset?.id;
      if (!tl.take || !tl.asset || seen.has(root)) continue;
      seen.add(root);
      const where = { at: tl.at, clip: tl.layer.clipId, scene: sceneAt(plan, tl.at) };
      const want = looks?.byTake?.[root] ?? looks?.byTake?.[tl.asset.id] ?? looks?.default ?? null;
      const got = takeLook(tl.take);
      if (want === false) continue; // the scene opts out (scene.look false)
      checked++;
      // without an expected look (an ordinary document) a missing record is a warning; with one it fails
      if (!got) { findings.push(finding(looks ? "fail" : "warn", `take "${root}" records no look, so its theme and background are unproven`, where)); continue; }
      if (want) {
        const wrong = KEYS.filter(k => want[k] !== undefined && got[k] !== undefined && String(got[k]) !== String(want[k])).map(k => `${k} ${got[k]} (want ${want[k]})`);
        const missing = KEYS.filter(k => want[k] !== undefined && got[k] === undefined);
        if (want.wallpaper && got.wallpaper && base(got.wallpaper) !== base(want.wallpaper)) wrong.push(`background ${base(got.wallpaper)} (want ${base(want.wallpaper)})`);
        if (wrong.length) findings.push(finding("fail", `take "${root}" was recorded in another look: ${wrong.join(", ")}`, where));
        if (missing.length) findings.push(finding("warn", `take "${root}" does not record ${missing.join(", ")}`, where));
      }
      if (catalogue) {
        const file = base(got.wallpaper);
        const entry = (catalogue.wallpapers ?? []).find(e => e.file === file);
        const mode = got.mode ?? (got.theme === "light" || got.theme === "dark" ? got.theme : undefined);
        if (!file) findings.push(finding("fail", `take "${root}" records no background`, where));
        else if (!entry) findings.push(finding("fail", `take "${root}": background ${file} is not in the look catalogue, so its contrast with the windows is unknown`, where));
        else if (!mode) findings.push(finding("warn", `take "${root}": colour mode unknown; the background's contrast floor cannot be checked`, where));
        else if (!suits(entry, mode, catalogue.floors)) findings.push(finding("fail", `take "${root}": background ${file} is under the ${mode} contrast floor (${entry.contrast?.[mode]?.ratio ?? "?"}:1, floor ${catalogue.floors?.[mode]?.ratio}:1)`, where));
      }
    }
    if (!checked && !findings.length) return { skipped: "no takes on the timeline" };
    return { findings, meta: { takes: checked, catalogue: Boolean(catalogue), expected: Boolean(looks) } };
  },
};
