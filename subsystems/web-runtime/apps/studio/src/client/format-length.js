// Small presentation helpers shared by Studio's root and its project tabs.

/** A length as m:ss (h:mm:ss past an hour). */
export function formatLength(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), sec = String(total % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}

/**
 * Draw a picture element (video, img or canvas) into the box it fills on screen, honouring its object-fit
 * (cover crops, contain letterboxes, anything else stretches), so a poster looks like what was shown.
 */
export function drawFitted(g, el, x, y, w, h, fit = "fill") {
  const nw = el.videoWidth || el.naturalWidth || el.width, nh = el.videoHeight || el.naturalHeight || el.height;
  if (!nw || !nh || !w || !h) return false;
  if (fit === "cover") {
    const scale = Math.max(w / nw, h / nh), sw = w / scale, sh = h / scale;
    g.drawImage(el, (nw - sw) / 2, (nh - sh) / 2, sw, sh, x, y, w, h);
  } else if (fit === "contain" || fit === "scale-down") {
    const scale = Math.min(w / nw, h / nh), dw = nw * scale, dh = nh * scale;
    g.drawImage(el, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh);
  } else g.drawImage(el, x, y, w, h);
  return true;
}
