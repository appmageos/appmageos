// One image-loading path for every first-party page.
//
// WebKitGTK 2.54: an image that finishes loading after the page's first paint, inside rounded,
// clipping containers, is decoded but not drawn until something repaints its ancestors (hover).
// Seen on Media radio favicons and Browser new-tab icons; the same class of bug as the
// SVG-filter dock icons (commit 7dcf4b7e). Proved on the VM: giving the image its own compositing
// layer draws it. An earlier fix added that layer in the image's load event, i.e. AFTER it had already
// been painted once without it, so every late image was re-composited as it arrived (a visible
// flash), and a station logo with transparent pixels was drawn over its app's fallback badge
// (initials and icon showing through the logo: Media radio, App Center).
//
// Now each <img> is classified when it enters the document, before the first paint
// (MutationObserver callbacks run before rendering):
// - every image: its own layer from the start (`os-img-layer`);
// - already available (memory cache): data-os-img="loaded" at once;
// - not yet loaded: data-os-img="loading",
//   invisible until it has loaded AND decoded, so it never shows half-drawn, as alt text, as a
//   broken-image glyph or in the wrong place; then "loaded" (fades in), or "error" (hidden).
// framework-base.css styles the states; an element with class `os-img-fallback` next to an image
// is hidden once that image has loaded, so a fallback never shows through a transparent logo.
// Measured on the VM (App Center): the bug is not only late images. A raster image
// (OpenAI Codex's 200x200 PNG; the simpleicons SVGs beside it were fine) inside a rounded
// overflow-hidden tile is drawn once and then dropped on the next repaint, even when cached:
// bright-pixel count 570 = tile empty in every steady frame; 931 = drawn, as soon as the image had
// its own layer. Synchronous decoding (decoding="sync") did not help. So EVERY image gets its
// layer at insertion, before its first paint; the old code gave it one at load, after a paint
// without it (the flash). The layer count is the same as before: every loaded image had one.
// Images much smaller than their box (16-48 px favicons in a card) get `os-img-small`, so an app
// can show them as a centred icon instead of a blurry full-bleed picture.

const FLAG = "__appmageImagePaintFix";
const STATE = "data-os-img";


function isImage(node) {
  return Boolean(node && node.tagName === "IMG" && node.classList && typeof node.setAttribute === "function");
}

function available(img) {
  return Boolean(img.complete && img.naturalWidth > 0);
}

function readShown(img) {
  return Math.max(Number(img.clientWidth) || 0, Number(img.clientHeight) || 0);
}

function markSize(img, shown = readShown(img)) {
  const natural = Math.max(Number(img.naturalWidth) || 0, Number(img.naturalHeight) || 0);
  if (natural > 0 && shown > 0 && natural * 2 <= shown) img.classList.add("os-img-small");
  else img.classList.remove("os-img-small");
}

/** Mark one image as loaded (after it decodes) or failed. Returns the state it ends in. */
export async function settleImage(img) {
  if (!isImage(img)) return null;
  if (!available(img)) {
    img.setAttribute(STATE, "error");
    return "error";
  }
  if (typeof img.decode === "function") {
    try { await img.decode(); } catch { /* a decode failure still leaves a drawable image or none */ }
  }
  // The source may have changed while decoding; that image settles on its own.
  if (img.getAttribute(STATE) !== "loading") return img.getAttribute(STATE);
  markSize(img);
  img.setAttribute(STATE, "loaded");
  return "loaded";
}

/** Classify one image as it enters the document (or changes source). */
export function trackImage(img, shown) {
  if (!isImage(img)) return null;
  if (!img.getAttribute("src") && !img.getAttribute("srcset")) return null;
  img.classList.add("os-img-layer");
  if (available(img)) {
    markSize(img, shown);
    img.setAttribute(STATE, "loaded");
    return "loaded";
  }
  if (img.complete) {
    // complete with no pixels: the load already failed.
    img.setAttribute(STATE, "error");
    return "error";
  }
  img.setAttribute(STATE, "loading");
  return "loading";
}

/** Kept for callers of the earlier API: an image that loaded paints in its own layer. */
export function markLoadedImage(target) {
  if (!isImage(target)) return false;
  if (target.classList.contains("os-img-layer")) return false;
  target.classList.add("os-img-layer");
  return true;
}

function imagesIn(node) {
  if (!node || node.nodeType !== 1) return [];
  if (node.tagName === "IMG") return [node];
  return typeof node.querySelectorAll === "function" ? Array.from(node.querySelectorAll("img")) : [];
}

/** Install once per document. Load and error events don't bubble: listen in the capture phase. */
export function installImagePaintFix(doc = globalThis.document) {
  if (!doc?.addEventListener || doc[FLAG]) return false;
  doc[FLAG] = true;
  const onSettled = (event) => {
    const img = event.target;
    if (!isImage(img)) return;
    if (event.type === "error") {
      img.setAttribute(STATE, "error");
      return;
    }
    if (img.getAttribute(STATE) !== "loaded") {
      if (img.getAttribute(STATE) !== "loading") img.setAttribute(STATE, "loading");
      settleImage(img);
    }
  };
  doc.addEventListener("load", onSettled, true);
  doc.addEventListener("error", onSettled, true);

  const Observer = doc.defaultView?.MutationObserver || globalThis.MutationObserver;
  if (typeof Observer === "function") {
    const observer = new Observer((mutations) => {
      const found = [];
      for (const m of mutations) {
        if (m.type === "attributes") {
          if (isImage(m.target)) found.push(m.target);
          continue;
        }
        for (const node of m.addedNodes || []) found.push(...imagesIn(node));
      }
      if (!found.length) return;
      // Read every size first (one layout), then write: never a layout per image.
      const shown = found.map((img) => (available(img) ? readShown(img) : 0));
      found.forEach((img, i) => {
        img.removeAttribute(STATE);
        trackImage(img, shown[i]);
      });
    });
    const start = () => {
      const root = doc.documentElement || doc.body;
      if (!root) return;
      observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["src", "srcset"] });
      if (typeof doc.querySelectorAll === "function") for (const img of doc.querySelectorAll("img")) trackImage(img);
    };
    if (doc.documentElement || doc.body) start();
    else doc.addEventListener("DOMContentLoaded", start, { once: true });
  }
  return true;
}
