// Rules for showing untrusted mail safely: Mail docs/usage.md, "Security of untrusted mail" (S1-S5).
import { escapeHtml } from "@appmage/app-sdk";

/** S1: any header field (subject, sender, recipients, preview, folder or file name) as HTML text. */
export const esc = (value) => escapeHtml(value ?? "");

/**
 * S1: a provider preview that arrives HTML-encoded (Gmail's snippet: "tomorrow&#39;s") as its plain text.
 * The result is still escaped with esc() before it is shown; decoding never creates markup.
 */
export function previewText(value) {
  const named = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: "\u00a0" };
  return String(value ?? "").replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/giu, (whole, code) => {
    if (code[0] === "#") {
      const n = code[1] === "x" || code[1] === "X" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : whole;
    }
    return named[code.toLowerCase()] ?? whole;
  });
}

/** S3: the mail frame's content policy. Nothing remote loads until images are allowed; scripts never run (S2). */
export function mailFrameCsp(allowRemote = false) {
  const remote = allowRemote ? " https: http:" : "";
  return [
    "default-src 'none'",
    "script-src 'none'",
    "form-action 'none'",
    `img-src data: cid:${remote}`,
    `style-src 'unsafe-inline'${remote}`,
    `font-src data:${remote}`,
    `media-src data:${remote}`
  ].join("; ");
}

/** S4: what a click on a link in a mail body does. Only web pages and mail addresses leave the frame. */
export function mailLinkAction(href) {
  let url;
  try { url = new URL(String(href || "")); } catch { return { kind: "ignore" }; }
  if (url.protocol === "http:" || url.protocol === "https:") return { kind: "browser", url: url.href };
  if (url.protocol === "mailto:") {
    const to = decodeURIComponent(url.pathname || "").split(",").map((a) => a.trim()).filter((a) => /^[^\s@<>"]+@[^\s@<>"]+$/u.test(a));
    return to.length ? { kind: "compose", to } : { kind: "ignore" };
  }
  return { kind: "ignore" };
}

/** S5: a received attachment's name as a plain base name: no folders, control characters or leading dots. */
export function safeAttachmentName(name) {
  const base = String(name ?? "").split(/[\\/]/u).pop()
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/gu, "")
    .replace(/^[.\s]+/u, "")
    .trim()
    .slice(0, 200);
  return base || "attachment";
}

/** S5: a declared attachment type, or a plain download when it is not a well-formed type. */
export function safeMimeType(type) {
  const value = String(type || "").trim().toLowerCase();
  return /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/u.test(value) ? value : "application/octet-stream";
}

/** Written text as the editor holds it: blank lines separate paragraphs. */
export const textHtml = (text) => String(text).split(/\n{2,}/u).map((p) => `<p>${esc(p).replace(/\n/gu, "<br>")}</p>`).join("");
