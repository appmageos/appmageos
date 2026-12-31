import { esc } from "./mailSafety.js";

// W13. A signature is plain text; in a mail it is one paragraph that starts with the usual "-- ".
const inHtml = (text) => String(text).replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;"); // as the editor writes text
const lines = (text) => String(text).split("\n");

export const signatureHtml = (text) => text ? `<p>-- <br>${lines(text).map(esc).join("<br>")}</p>` : "";

/** The place of this signature in a body the editor wrote. */
function placeOf(html, text) {
  if (!text) return null;
  const pattern = lines(text).map((line) => inHtml(line.trim()).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&").replace(/["']|&quot;|&#39;/gu, "(?:\"|'|&quot;|&#39;)").replace(/\s+/gu, "(?:\\s|&nbsp;)+")).join("\\s*<br[^>]*>\\s*");
  return new RegExp(`<p[^>]*>--(?:\\s|&nbsp;)*<br[^>]*>\\s*${pattern}\\s*</p>`, "u").exec(html);
}

export const hasSignature = (html, text) => Boolean(placeOf(html, text));

/** Which of these signatures ({ name, text }) a body has: its text, or "" when it has none of them. */
export const signatureIn = (html, list) => list.find(({ text }) => hasSignature(html, text))?.text || "";

/** The body with another account's signature: in the old one's place, or before a quoted mail, or at the end. */
export function changeSignature(html, old, next) {
  const there = placeOf(html, old);
  if (there) return html.slice(0, there.index) + signatureHtml(next) + html.slice(there.index + there[0].length);
  if (old || !next) return html; // the person took it out, or there is none to add
  const quote = html.search(/<hr\b/u), at = quote < 0 ? html.length : quote;
  return `${html.slice(0, at)}${signatureHtml(next)}${html.slice(at)}`;
}
