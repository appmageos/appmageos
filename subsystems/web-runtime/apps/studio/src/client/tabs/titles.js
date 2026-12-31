// The titles a person can add, in their words, and the template and fields each one is. Every other template stays
// reachable with studio plugins and studio patch.
export const TITLE_KINDS = [
  { id: "title", label: "Title over the picture", template: "title-card", fixed: { background: "transparent" }, main: "title", second: "subtitle" },
  { id: "card", label: "Title on its own background", template: "title-card", fixed: { background: "brand" }, main: "title", second: "subtitle" },
  { id: "name", label: "Name or label in the corner", template: "lower-third", fixed: {}, main: "text", second: "detail" },
  { id: "caption", label: "Caption at the bottom", template: "captions", fixed: { position: "bottom" }, main: "text", second: null },
  { id: "end", label: "Closing title", template: "end-card", fixed: {}, main: "headline", second: "cta" },
];

/** Which of them a clip is, or null for a template a person edits elsewhere. */
export function titleKindOf(clip) {
  if (!clip?.template) return null;
  if (clip.template === "title-card") return TITLE_KINDS[clip.params?.background === "transparent" ? 0 : 1];
  return TITLE_KINDS.find(k => k.template === clip.template) ?? null;
}

/** The template params for a kind's text; an empty second line is left out. */
export function titleParams(kind, { text, second }) {
  return { ...kind.fixed, [kind.main]: String(text ?? "").trim(), ...(kind.second && String(second ?? "").trim() ? { [kind.second]: String(second).trim() } : {}) };
}
