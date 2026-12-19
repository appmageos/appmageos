// Check 4, highlights: a director highlight points at something the take recorded, on that take, and stays in frame.
//   provenance  on a capture take, the mark names its source (`source: {take, mark, look}`, written when the region is resolved from a
//               recorded click/element rect): the take is the clip's own, the mark is in its event log, the look
//               id is the take's. A region typed in by hand (or measured on another take) fails: it drifts on a retake.
//   size        no full-frame or near-full-frame rect (a "highlight" of everything points at nothing)
//   in frame    the region, through the clip's box, fit and camera, stays inside the frame for the whole mark
//   text        when the source names the target's text, OCR of the region at the mark finds it (ctx.ocrRegion)
//   voice box   no mark on the voice pill or its cards (warn)
//   colours     a mark's colour reads unlike its chapter's accent and unlike the other roles' colours
//               (2026-12-10: input and result always look different from each other and from the chapter accent)
import { assetIndex, finding, r2, sceneAt } from "../common.js";
import { toRect, colorsClash, HIGHLIGHT_TIMING } from "../../engine/Highlights.js";

export const HIGHLIGHT_RULES = Object.freeze({ maxArea: 0.5, maxSide: 0.92, frameSlack: 0.004 });

/** The look id a take was recorded in: take.look.id, or a `look` note mark ("look {json}" / data.look). */
export function takeLook(take) {
  if (!take) return null;
  if (take.look) return take.look;
  for (const m of take.markList ?? []) {
    if (m.data?.look) return m.data.look;
    const hit = /^look[: ]\s*(\{.*\})\s*$/.exec(m.label ?? "");
    if (m.kind === "note" && hit) { try { return JSON.parse(hit[1]); } catch { /* not a look note */ } }
  }
  return null;
}
/** The voice pill and everything in it (its heard line, shown cards, actions). */
export const VOICE_BOX_SELECTOR = /\[data-assistant-voice|assistant-voice|\.aiv-|voice-card|voice-pill|os-assist-strip/u;
/** Why a highlight's source points at the voice box, or null. */
export function voiceBoxTarget(source) {
  const target = String(source?.target ?? "");
  const click = /^click\s+(.+)$/su.exec(target);
  if (click && VOICE_BOX_SELECTOR.test(click[1])) return `a click on ${click[1]}`;
  if (/^heard-\d+$/u.test(target)) return `${target}, the voice pill as the line is said`;
  if (VOICE_BOX_SELECTOR.test(String(source?.selector ?? ""))) return `measured on ${source.selector}`;
  return null;
}
export const lookId = look => (look == null ? null : typeof look === "string" ? look : look.id ?? null);

const fuzzyHas = (haystack, needle) => {
  const n = String(needle).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  const h = String(haystack).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  return n.length > 0 && h.includes(n);
};

export const highlights = {
  id: "highlights",
  title: "Highlights point at the recorded target",
  async run({ plan, state, ocrRegion }) {
    const { byId } = assetIndex(state);
    const layers = new Map((plan.layers ?? []).filter(l => l.type === "media" && !l.transitionOf).map(l => [l.clipId, l]));
    const marksOut = (plan.layers ?? []).filter(l => l.template === "highlight-mark");
    const findings = [];
    const pending = [];
    let marks = 0, ocrChecked = 0;
    for (const track of state.presentation?.tracks ?? []) {
      for (const clip of track.clips ?? []) {
        const host = layers.get(clip.id);
        const asset = byId.get(String(clip.asset ?? "").replace(/^asset:/, ""));
        const take = asset?.facts?.take;
        const effects = (clip.effects ?? []).filter(e => e.plugin === "highlight");
        effects.flatMap(e => e.params?.marks ?? []).sort((a, b) => a.from - b.from).forEach((m, i) => {
          marks++;
          const at = host ? host.at + m.from : null;
          const where = { at, until: host ? host.at + (m.to ?? m.from + HIGHLIGHT_TIMING.defaultDuration) : null, clip: clip.id, scene: at === null ? null : sceneAt(plan, at) };
          const r = toRect(m.region);
          const label = `highlight "${m.tag ?? m.style}" at ${m.from} s`;
          // the voice box is never highlighted ("the voice box is clearly understood"): a mark on the
          // voice pill or its cards, by its target (a click on it, a heard-<n> mark) or by the selector it was measured on
          const voice = voiceBoxTarget(m.source);
          if (voice) findings.push(finding("warn", `${label}: it highlights the voice box (${voice}); point it at the app content instead`, where));
          // provenance
          const src = m.source;
          // Imported footage (a clip or still that is no capture take) has no event log and no retakes: its
          // region is fixed to the file, so there is nothing to prove it against and nothing for it to drift
          // from (2026-12-11 default VM: every highlight on an imported launch clip failed the gate here).
          if (asset && !take && !src) { /* provenance does not apply; size, frame and colours still do */ }
          else if (!src) findings.push(finding("fail", `${label}: its region is typed in, not taken from this take's recorded clicks or element rects${m.note ? ` (${String(m.note).slice(0, 90)})` : ""}; name a target so it is measured on every take`, where));
          else {
            // a speed-ramped copy of the take (studio.speed-ramp, facts.speedRamps.source) is still that take: its
            // marks are remapped onto the ramped timeline (b3, 2026-12-10)
            const playsTake = (a) => { for (let x = a, n = 0; x && n < 8; x = byId.get(x.facts?.speedRamps?.source), n++) if (x.id === src.take) return true; return false; };
            if (src.take && asset && !playsTake(asset)) findings.push(finding("fail", `${label}: measured on take "${src.take}", but the clip plays "${asset.id}"`, where));
            const ref = src.mark ?? src.target;
            // "<label>#<n>": the n-th such mark; only a trailing number counts, an id selector keeps its "#" (b6 on the
            // 2026-12-11: "click #btn-tab-unlock" was looked up as "click " and failed the gate)
            const [, lab, nth] = String(ref ?? "").match(/^(.*?)(?:#(\d+))?$/);
            const hits = (take?.markList ?? []).filter(x => x.label === lab || `${x.kind}:${x.label}` === lab);
            if (!ref || !hits[(Number(nth) || 1) - 1]) findings.push(finding("fail", `${label}: its source "${ref}" is not in the take's event log`, where));
            const tl = lookId(takeLook(take));
            if (src.look !== undefined && tl !== null && lookId(src.look) !== tl) findings.push(finding("fail", `${label}: measured in look "${lookId(src.look)}", the take was recorded in "${tl}"`, where));
            else if (src.look === undefined || tl === null) findings.push(finding("warn", `${label}: the look id of the measurement or of the take is not recorded`, where));
          }
          // size
          if (r.w * r.h > HIGHLIGHT_RULES.maxArea || (r.w > HIGHLIGHT_RULES.maxSide && r.h > HIGHLIGHT_RULES.maxSide) || r.w >= 0.98 || r.h >= 0.98) {
            findings.push(finding("fail", `${label}: the region is ${Math.round(r.w * 100)}% x ${Math.round(r.h * 100)}% of the frame; a full-frame mark points at nothing`, where));
          }
          if (r.x < -HIGHLIGHT_RULES.frameSlack || r.y < -HIGHLIGHT_RULES.frameSlack || r.x + r.w > 1 + HIGHLIGHT_RULES.frameSlack || r.y + r.h > 1 + HIGHLIGHT_RULES.frameSlack) {
            findings.push(finding("fail", `${label}: the region [${[r.x, r.y, r.w, r.h].map(r2).join(", ")}] reaches outside the recording`, where));
          }
          // in frame through the camera (the compiled mark layer's per-frame track)
          const out = marksOut.find(l => l.clipId === `${clip.id}~highlight-${i + 1}`);
          const bad = (out?.params?.track ?? []).find(s => s.x < -HIGHLIGHT_RULES.frameSlack || s.y < -HIGHLIGHT_RULES.frameSlack || s.x + s.w > 1 + HIGHLIGHT_RULES.frameSlack || s.y + s.h > 1 + HIGHLIGHT_RULES.frameSlack);
          if (bad) findings.push(finding("fail", `${label}: the camera puts the target partly outside the frame ${r2(bad.t)} s into the mark`, where));
          pending.push({ m, where, label, src, host, asset });
        });
      }
    }
    // colours: every expanded mark against its chapter accent and the other roles (as resolved for its effect)
    for (const l of marksOut) {
      const h = l.highlight;
      if (!h) continue;
      const where = { at: l.at, until: l.at + l.duration, clip: l.clipId.split("~")[0], scene: sceneAt(plan, l.at) };
      const label = `highlight "${l.params?.tag ?? l.params?.style}" (${h.role})`;
      if (h.chapterAccent && colorsClash(l.params?.accent, h.chapterAccent)) findings.push(finding("fail", `${label}: its colour ${l.params.accent} reads as the chapter accent ${h.chapterAccent}`, where));
      for (const [role, c] of Object.entries(h.colors ?? {})) {
        if (role !== h.role && colorsClash(l.params?.accent, c)) findings.push(finding("fail", `${label}: its colour ${l.params.accent} reads as the ${role} colour ${c}`, where));
      }
    }
    // text: OCR of the target region at the middle of the mark, when its source names the text
    if (ocrRegion) {
      for (const q of pending) {
        if (!q.src?.text || !q.host || !q.asset?.media) continue;
        const m = q.m;
        const v = (q.host.in ?? 0) + (m.from + (m.to ?? m.from + HIGHLIGHT_TIMING.defaultDuration)) / 2;
        const text = await ocrRegion({ asset: q.asset, media: q.asset.media, t: v, region: toRect(m.region) }).catch(() => null);
        ocrChecked++;
        if (text === null) findings.push(finding("warn", `${q.label}: could not read the region to check "${q.src.text}"`, q.where));
        else if (!fuzzyHas(text, q.src.text)) findings.push(finding("fail", `${q.label}: "${q.src.text}" is not inside the region at that time (read: "${String(text).trim().slice(0, 60)}")`, q.where));
      }
    }
    return { findings, meta: { marks, ocrChecked } };
  },
};
