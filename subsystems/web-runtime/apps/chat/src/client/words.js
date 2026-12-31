import { appDialogs, fieldOwnsKey } from "@appmage/app-sdk/component";
import { sessionFormatsTag } from "@appmage/app-sdk/region-formats";

/** A text in the person's language; {values} are filled in. */
export const tr = (key, values = {}) => globalThis.translationManager?.t(key, values)
  ?? String(key).replace(/\{(\w+)\}/gu, (whole, name) => values[name] ?? whole);

/** Waits for something the person asked for; what could not be done is said, in the words the answer gives. */
export async function said(work) {
  const res = await Promise.resolve(work).catch(() => ({ success: false }));
  if (res?.success === false && !res.outbox) await appDialogs.alert(tr(res.error || "That did not work. Try again.", res.values), { title: tr("Chat") });
  return res;
}

/** Times and dates as the person set them in Language & Region; otherwise as their language writes them. */
const formats = () => sessionFormatsTag() || globalThis.translationManager?.currentLanguage || [];
export const clock = (at) => new Date(at).toLocaleTimeString(formats(), { hour: "numeric", minute: "2-digit" });
/** "Today", "Yesterday" or the date, written with these options. */
export function day(at, options) {
  const date = new Date(at), yesterday = new Date();
  if (date.toDateString() === yesterday.toDateString()) return tr("Today");
  yesterday.setDate(yesterday.getDate() - 1);
  return date.toDateString() === yesterday.toDateString() ? tr("Yesterday") : date.toLocaleDateString(formats(), options);
}

/** The picture of a chat, kept on this computer; null when there is none. */
export function photoOf(conv) {
  const id = conv?.avatarBlobId;
  if (!id || /^[a-z]+:/iu.test(id)) return null;
  return id.startsWith("/api/") ? id : `/api/blobs/${encodeURIComponent(id)}`;
}

/** The text a person wrote in a message: its own, else the caption of a photo, video or file. */
export const ownText = (message) => {
  const parts = message?.parts || [];
  return (parts.find((p) => p.kind === "text") || parts.find((p) => p.textContent && ["image", "video", "document", "file"].includes(p.kind)))?.textContent || "";
};

/** Whether a chat is muted now: the time of its mute may have passed while it is shown. */
export const isMuted = (conv) => Boolean(conv?.isMuted) && !(conv.muteUntil && Date.parse(conv.muteUntil) <= Date.now());
/** "Until 18:30", with the day when it isn't today; empty when it has no end. */
export function mutedUntil(conv) {
  if (!isMuted(conv) || !conv.muteUntil) return "";
  const today = new Date(conv.muteUntil).toDateString() === new Date().toDateString();
  return tr("Until {time}", { time: `${today ? "" : `${day(conv.muteUntil, { weekday: "short", day: "numeric", month: "short" })}, `}${clock(conv.muteUntil)}` });
}

/** What a message without text is called, by its kind. */
const KINDS = { image: ["📷", "Photo"], video: ["🎥", "Video"], audio: ["🎤", "Audio"], voice: ["🎤", "Voice message"], voice_note: ["🎤", "Voice message"], document: ["📄", "Document"], file: ["📄", "Document"], sticker: ["💟", "Sticker"], location: ["📍", "Location"], contact: ["👤", "Contact"] };
export const kindName = (kind) => tr(KINDS[kind]?.[1] || "Message");
/** What the file of a message is called: its own name, else what it is. */
export const fileNameOf = ({ kind, metadata } = {}) => metadata?.originalFilename || metadata?.filename || metadata?.fileName || kindName(kind);
export const kindLabel = (kind) => (KINDS[kind] ? `${KINDS[kind][0]} ${kindName(kind)}` : kindName(kind));

/** The last message in the list. The stored line names a photo or a deleted message in English; those are translated. */
const STORED = new Map([...Object.values(KINDS), ["🚫", "This message was deleted"]].map(([sign, words]) => [`${sign} ${words}`, [sign, words]]));
export function previewText(stored) {
  const known = STORED.get(stored);
  return known ? `${known[0]} ${tr(known[1])}` : stored || "";
}

/** A row that is clicked works with Enter and Space too. */
export function pressWithKeys(element) {
  element.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    if (fieldOwnsKey(event) || event.target?.getAttribute?.("role") !== "button") return; // a real button does this itself
    event.preventDefault();
    event.target.click();
  });
}
