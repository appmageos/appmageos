import { escapeHtml } from "@appmage/app-sdk";

// Attached files travel in the message as lines "[File: <path>]" (assistant-chat-parity.md), so the Assistant, MageLink
// and the history all read the same text. The window shows them as files, here and in the message box.
const FILE_LINE = /^\[File: (.+)\]$/u;

export const messageWith = (text, files) => [text.trim(), ...files.map((path) => `[File: ${path}]`)].filter(Boolean).join("\n");

/** A message's own words and the files attached to it. */
export function splitMessage(message) {
  const files = [], words = [];
  for (const line of String(message || "").split("\n")) {
    const file = FILE_LINE.exec(line.trim())?.[1];
    if (file) { if (!files.includes(file)) files.push(file); } else words.push(line);
  }
  return { text: words.join("\n").trim(), files };
}

export const fileName = (path) => path.replace(/\/+$/u, "").split("/").pop() || path;

/** The person's message as shown: its words, and its files as buttons that open them. */
export function messageHtml(message, t) {
  const { text, files } = splitMessage(message);
  if (!files.length) return escapeHtml(message || "");
  return `${text ? `<div>${escapeHtml(text)}</div>` : ""}<div class="aga-files">${files.map((path) => `<button type="button" class="aga-file aga-shown-open" data-kind="file" data-target="${escapeHtml(path)}" title="${escapeHtml(path)}" aria-label="${escapeHtml(t("Open {{name}}", { name: fileName(path) }))}"><i class="bi bi-paperclip" aria-hidden="true"></i><span dir="auto">${escapeHtml(fileName(path))}</span></button>`).join("")}</div>`;
}
