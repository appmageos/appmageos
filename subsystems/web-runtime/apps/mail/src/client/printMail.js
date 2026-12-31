import { renderUntrusted } from "@appmage/app-sdk";
import { esc } from "./mailSafety.js";

const tr = (key, values) => globalThis.translationManager?.t(key, values) ?? key;
const people = (list) => (list || []).map((p) => typeof p === "string" ? p : p.name && p.name !== p.address ? `${p.name} <${p.address || p.email}>` : p.address || p.email).filter(Boolean).join(", ");

export const PRINT_STYLE = `h1 { font-size: 16pt; margin: 0 0 6mm; } section { margin-bottom: 8mm; } .head { border-bottom: 1px solid #999; margin-bottom: 3mm; padding-bottom: 2mm; font-size: 10pt; }
  table { max-width: 100%; border-collapse: collapse; } blockquote { margin: 0; padding-inline-start: 4mm; border-inline-start: 2px solid #ccc; } a { color: inherit; } section, p { overflow-wrap: anywhere; }`;

/** W15. A conversation as markup for the printer. It leaves the mail's own frame, so only its text, links and tables are taken: no picture, style or script of it. */
export function printableMail(messages, formatDate = String) {
  return `<h1 dir="auto" data-i18n-skip>${esc(messages.at(-1)?.subject || tr("(No Subject)"))}</h1>${messages.map((m) => `<section>
    <div class="head"><b>${esc(people([m.from].filter(Boolean)))}</b><br>${esc(formatDate(m.date))}${m.to?.length ? `<br>${esc(tr("To: {list}", { list: people(m.to) }))}` : ""}${m.cc?.length ? `<br>${esc(tr("Cc: {list}", { list: people(m.cc) }))}` : ""}${m.attachments?.length ? `<br>${esc(m.attachments.map((a) => a.filename).join(", "))}` : ""}</div>
    <div dir="auto">${m.bodyHtml && m.bodyHtml !== m.bodyText ? renderUntrusted(m.bodyHtml, { format: "html" }) : `<p>${esc(m.bodyText || "").replace(/\n/gu, "<br>")}</p>`}</div></section>`).join("")}`;
}
