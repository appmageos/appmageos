/** Contact fields come from remote address books and the user: they are data, never markup. Escape every one before innerHTML. */
const MAP = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;", "`": "&#96;" };
export function esc(value) {
  return String(value ?? "").replace(/[&<>"'`]/g, char => MAP[char]);
}
/** Only http(s), data:image and blob: image sources may reach an <img src>; anything else renders the initials fallback. */
export function safeImageSrc(value) {
  const text = String(value ?? "");
  return /^(https?:\/\/|blob:|data:image\/(png|jpe?g|gif|webp);base64,|\/)/iu.test(text) ? text : "";
}
/** Only http(s), mailto and tel links may be opened; anything else (javascript:, data:, file:) is no link. */
export function safeUrl(value) {
  const text = String(value ?? "").trim();
  if (/[\u0000-\u001f\u007f\s]/u.test(text)) return "";
  return /^(https?:\/\/[^/?#]|mailto:[^/]|tel:\+?[0-9])/iu.test(text) ? text : "";
}
/** A tel: link carries only the dialable characters of a phone number, whatever the stored value holds. */
export function telHref(phone) {
  const digits = String(phone ?? "").replace(/[^0-9+*#]/gu, "");
  return digits ? `tel:${digits}` : "";
}
/** What a button of a contact opens: the Phone app's dial pad, a WhatsApp chat, a new email, or a website. */
export function reachUrl(way, value) {
  const text = String(value ?? "");
  if (way === "call") return telHref(text);
  if (way === "whatsapp") return `https://wa.me/${text.replace(/[^0-9]/gu, "")}`;
  if (way === "email") return `mailto:${encodeURIComponent(text)}`;
  return /^[a-z][a-z0-9+.-]*:(?!\d+(?:[/?#]|$))/iu.test(text) ? text : `https://${text}`;
}
/** Everything a person copies of a contact, as plain text. */
export function contactText(contact) {
  const labelled = list => (list || []).map(item => `${String(item.label ?? "")}: ${String(item.value ?? "")}`);
  return [String(contact.displayName ?? ""), ...labelled(contact.phones), ...labelled(contact.emails),
    ...(contact.addresses || []).map(item => String(item.address ?? "")), ...(contact.websites || []).map(item => String(item.value ?? ""))].join("\n");
}
/** Open a link through the OS's open-with routing (DesktopAppRegistryRpc.openUrl), only when safeUrl accepts it. */
export function openLink(rpc, value) {
  const url = safeUrl(value);
  if (!url) return Promise.resolve(false);
  return Promise.resolve(rpc("DesktopAppRegistryRpc.openUrl", { url })).then(() => true);
}
