// Check 1, captions: the caption audit (engine/CaptionAudit.js, by the compiler's record of where each caption line
// came from) as a gate. Each spoken line captioned once, no cue without heard speech, the wake word joined to its
// request, the last word present, within the audit's timing tolerance of the heard speech, one line over drawings.
import { auditCaptions, CAPTION_AUDIT } from "../../engine/CaptionAudit.js";
import { finding, sceneAt } from "../common.js";

export const captions = {
  id: "captions",
  title: "Captions match what is heard",
  run({ plan, state, range }) {
    if (!plan.captionAudit) return { skipped: "the compiled plan has no caption record (plan.captionAudit); compile with this engine" };
    const audit = auditCaptions(plan, state, range ?? {});
    const findings = audit.rows.filter(r => !r.pass).map(r => finding("fail", `${r.why.join("; ") || "caption check failed"}: "${String(r.cue).slice(0, 80)}"`,
      { at: r.start, until: r.end ?? null, clip: r.clip, scene: sceneAt(plan, r.start), data: { checks: r.checks, delta: r.delta, kind: r.kind } }));
    return { findings, meta: { lines: audit.rows.length, failing: audit.failures, timingTolerance: CAPTION_AUDIT.timing } };
  },
};
