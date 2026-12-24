// Two behaviours of pictures, installed once per page (ApplicationClient), as listeners because the
// pages' content policy refuses event handler attributes:
// - a picture from outside (Security.js remoteImageHtml) loads when a person clicks its button;
// - a picture that fails to load does what its data-img-fallback says: "remove", "next" (hide it and
//   show the element after it; data-img-fallback-display, else flex) or "icon" (the plain app icon).
const FLAG = Symbol.for("appmage.remoteImages");
const PLAIN_ICON = "/assets/icons?name=application-x-executable";

/** Replaces the button by the picture. Only a real click counts: no script and no agent loads it. */
export function loadRemoteImage(event) {
  const button = (event.composedPath?.()[0] ?? event.target)?.closest?.("[data-remote-image]");
  if (!button || event.isTrusted !== true) return false;
  let url;
  try { url = new URL(button.getAttribute("data-remote-image")); } catch { return false; }
  if (url.protocol !== "https:" && url.protocol !== "http:") return false;
  event.preventDefault();
  event.stopPropagation();
  const image = button.ownerDocument.createElement("img");
  image.className = "os-remote-image-shown";
  image.alt = button.getAttribute("data-alt") || "";
  image.referrerPolicy = "no-referrer";
  image.src = url.href;
  button.replaceWith(image);
  return true;
}

export function imageFailed(event) {
  const image = event.composedPath?.()[0] ?? event.target;
  const what = image?.tagName === "IMG" ? image.getAttribute("data-img-fallback") : null;
  if (!what) return;
  image.removeAttribute("data-img-fallback"); // once: a fallback that fails too is left as it is
  if (what === "remove") image.remove();
  else if (what === "icon") image.src = PLAIN_ICON;
  else if (what === "next") {
    image.style.display = "none";
    if (image.nextElementSibling) image.nextElementSibling.style.display = image.getAttribute("data-img-fallback-display") || "flex";
  }
}

export function installRemoteImages(doc = globalThis.document) {
  if (!doc?.addEventListener || doc[FLAG]) return false;
  doc[FLAG] = true;
  doc.addEventListener("click", loadRemoteImage, true);
  doc.addEventListener("error", imageFailed, true);
  return true;
}
