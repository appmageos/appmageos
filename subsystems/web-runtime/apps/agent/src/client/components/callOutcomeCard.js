// callOutcomeCard -- the result card of a call the Assistant made (Assistant phone calls design
// §4.1 step 11): a status chip, the facts it got, what it agreed to, what it kept off the line,
// and its suggested follow-ups. A follow-up only fills the message box: the person sends it, and
// the normal permission rules apply (the call agent never runs follow-ups itself).
import { escapeHtml as esc } from "@appmage/app-sdk";

const STATUS = Object.freeze({
  achieved: { icon: "bi-check-circle-fill", tone: "success" },
  partial: { icon: "bi-circle-half", tone: "warning" },
  "not-achieved": { icon: "bi-x-circle-fill", tone: "danger" },
  "no-answer": { icon: "bi-telephone-x", tone: "secondary" },
  busy: { icon: "bi-telephone-minus", tone: "secondary" },
  "voicemail-left": { icon: "bi-voicemail", tone: "info" },
  refused: { icon: "bi-slash-circle", tone: "danger" },
  "handed-to-person": { icon: "bi-person-fill", tone: "info" },
  failed: { icon: "bi-exclamation-triangle-fill", tone: "danger" },
});

/** The chip's words, each a literal key for the translation check. */
const labels = (t) => ({
  achieved: t("Done"), partial: t("Partly done"), "not-achieved": t("Not done"), "no-answer": t("No answer"), busy: t("Busy"),
  "voicemail-left": t("Left a voicemail"), refused: t("Refused"), "handed-to-person": t("You took over"), failed: t("Failed"),
});

const strings = (v, max) => (Array.isArray(v) ? v : []).map((x) => String(x ?? "").trim().slice(0, 200)).filter(Boolean).slice(0, max);

/** The outcome as stored with the message, bounded and cleaned; null when it is not one. */
export function normalizeOutcome(raw) {
  if (!raw || typeof raw !== "object" || !STATUS[raw.status]) return null;
  return {
    status: raw.status,
    target: String((typeof raw.target === "object" ? raw.target?.label || raw.target?.number : raw.target) || "").slice(0, 120),
    summary: String(raw.summary || "").slice(0, 400),
    facts: (Array.isArray(raw.facts) ? raw.facts : []).map((f) => ({ label: String(f?.label || "").slice(0, 60), value: String(f?.value || "").slice(0, 200) })).filter((f) => f.value).slice(0, 12),
    commitments: strings(raw.commitments, 6),
    followUps: strings(raw.followUps, 4),
    blocked: strings(raw.blocked, 6),
    durationSec: Math.max(0, Math.round(Number(raw.durationSec) || 0)),
    attempts: Math.max(1, Math.round(Number(raw.attempts) || 1)),
  };
}

export function callOutcomeHtml(raw, t = (s) => s) {
  const o = normalizeOutcome(raw);
  if (!o) return "";
  const s = STATUS[o.status];
  const minutes = o.durationSec ? `${Math.floor(o.durationSec / 60)}:${String(o.durationSec % 60).padStart(2, "0")}` : "";
  const meta = [minutes, o.attempts > 1 ? t("{count} attempts").replace("{count}", String(o.attempts)) : ""].filter(Boolean).join(" · ");
  return `<figure class="aga-call-outcome" data-status="${esc(o.status)}">
    <figcaption><i class="bi bi-telephone-outbound"></i><span class="aga-call-target" data-i18n-skip>${esc(o.target)}</span>
      <span class="aga-call-status text-bg-${esc(s.tone)}"><i class="bi ${esc(s.icon)}"></i>${esc(labels(t)[o.status])}</span>${meta ? `<span class="aga-call-meta">${esc(meta)}</span>` : ""}</figcaption>
    ${o.summary ? `<p data-i18n-skip>${esc(o.summary)}</p>` : ""}
    ${o.facts.length ? `<dl>${o.facts.map((f) => `<dt>${esc(f.label || t("Note"))}</dt><dd data-i18n-skip>${esc(f.value)}</dd>`).join("")}</dl>` : ""}
    ${o.commitments.length ? `<p class="aga-call-agreed"><strong>${esc(t("Agreed for you"))}:</strong> <span data-i18n-skip>${o.commitments.map(esc).join("; ")}</span></p>` : ""}
    ${o.blocked.length ? `<p class="aga-call-kept"><i class="bi bi-shield-lock"></i> ${esc(t("Kept off the call"))}: ${o.blocked.map(esc).join(", ")}</p>` : ""}
    ${o.followUps.length ? `<div class="aga-call-followups" data-i18n-skip>${o.followUps.map((f) => `<button type="button" class="aga-call-followup" data-followup="${esc(f)}">${esc(f)}</button>`).join("")}</div>` : ""}
  </figure>`;
}
