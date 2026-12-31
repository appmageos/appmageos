/** Event fields come from remote calendars and invitations: they are data, never markup. Escape every one before innerHTML. */
const MAP = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;", "`": "&#96;" };
export function esc(value) {
  return String(value ?? "").replace(/[&<>"'`]/g, char => MAP[char]);
}
/** Only http(s), mailto and tel links may reach an href or be opened; anything else (javascript:, data:, file:) is no link. */
export function safeUrl(value) {
  const text = String(value ?? "").trim();
  if (/[\u0000-\u001f\u007f\s]/u.test(text)) return "";
  return /^(https?:\/\/[^/?#]|mailto:[^/]|tel:\+?[0-9])/iu.test(text) ? text : "";
}
/** A calendar's colour comes from the remote account too: only a hex, rgb()/hsl() or bare colour name may reach a style. */
export function safeColor(value, fallback = "#3b82f6") {
  const text = String(value ?? "").trim();
  return /^(#[0-9a-f]{3,8}|(rgb|hsl)a?\([0-9.,%\s/]+\)|[a-z]{3,20})$/iu.test(text) ? text : fallback;
}
const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
/**
 * An event description is often HTML (Google, Outlook). It is shown as text: tags are dropped, block ends become
 * line breaks and entities are decoded, so nothing in it is ever parsed as markup.
 */
export function descriptionText(value) {
  return String(value ?? "")
    .replace(/<\s*(script|style)\b[\s\S]*?<\s*\/\s*\1\s*>/giu, "")
    .replace(/<\s*br\s*\/?\s*>|<\s*\/\s*(p|div|li|tr|h[1-6])\s*>/giu, "\n")
    .replace(/<[^>]*>?/gu, "")
    .replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/giu, (match, name) => {
      if (name[0] !== "#") return ENTITIES[name.toLowerCase()] ?? match;
      const code = name[1] === "x" || name[1] === "X" ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}
/** Description as escaped text with its http(s)/mailto/tel links made clickable (opened by openLink, never by the page). */
export function descriptionHtml(value) {
  const text = descriptionText(value);
  const linkPattern = /(https?:\/\/[^\s<>"']+|mailto:[^\s<>"']+|tel:\+?[0-9][0-9\-().\s]*[0-9])/giu;
  let out = "";
  let last = 0;
  for (const match of text.matchAll(linkPattern)) {
    const shown = match[0].replace(/[.,;:!?)]+$/u, "");
    const url = safeUrl(shown.replace(/\s/gu, ""));
    out += esc(text.slice(last, match.index));
    out += url ? `<a href="${esc(url)}" class="calendar-desc-link" data-url="${esc(url)}" rel="noopener noreferrer">${esc(shown)}</a>` : esc(shown);
    last = match.index + shown.length;
  }
  return (out + esc(text.slice(last))).replace(/\n/gu, "<br>");
}
/** Open a link through the OS's open-with routing (DesktopAppRegistryRpc.openUrl), only when safeUrl accepts it. */
export function openLink(rpc, value) {
  const url = safeUrl(value);
  if (!url) return Promise.resolve(false);
  return Promise.resolve(rpc("DesktopAppRegistryRpc.openUrl", { url })).then(() => true);
}
/** A click on a link: one that doesn't open says so with `notice`, or the click would seem to do nothing. */
export function followLink(rpc, value, { log, notice }) {
  return openLink(rpc, value).then((opened) => { if (!opened) throw new Error("not a link that can be opened"); })
    .catch((error) => { log?.warn?.("Link not opened", { message: error.message }); notice?.("The link could not be opened. Try again."); });
}
