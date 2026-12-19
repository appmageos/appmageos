// Finds Spark, the AppMageOS mascot, in a frame: a violet body (hue 245-290, not the bright orb of the voice panel)
// around a near-black face screen. Measured on the 2026-12-10 takes (body ~hsv 260/0.6/0.6, face v < 0.05, the
// panel's orb v > 0.85 with no dark face; the face reads up to v 0.15 over a dark window: s09c on a test laptop, 2026-12-11,
// where 0.09 missed Spark in every frame). Returns its box in fractions of the frame, and whether it touches an edge
// (part of Spark is outside the picture). Only the picture is used: no take needs to record anything.
export const SPARK_COLORS = Object.freeze({ hue: [245, 292], sat: [0.35, 0.9], val: [0.28, 0.82], faceVal: 0.15, minFace: 0.06, minArea: 0.0012, minFill: 0.18, maxW: 0.3, maxH: 0.45 });

function hsv(r, g, b) {
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  let h = 0;
  if (d) h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [(h * 60 + 360) % 360, max ? d / max : 0, max / 255];
}

/** {box: {x, y, w, h}, edge, area} of the largest Spark-like blob, or null. `img`: {width, height, data (RGB)}. */
export function findSpark(img, colors = SPARK_COLORS) {
  const { width: W, height: H, data } = img;
  const body = new Uint8Array(W * H), dark = new Uint8Array(W * H);
  for (let p = 0; p < W * H; p++) {
    const [h, s, v] = hsv(data[p * 3], data[p * 3 + 1], data[p * 3 + 2]);
    if (h >= colors.hue[0] && h <= colors.hue[1] && s >= colors.sat[0] && s <= colors.sat[1] && v >= colors.val[0] && v <= colors.val[1]) body[p] = 1;
    else if (v < colors.faceVal) dark[p] = 1;
  }
  // connected violet blobs (4-neighbour), joined across a small gap so the body around the face counts as one
  const seen = new Uint8Array(W * H);
  let best = null;
  const stack = [];
  for (let p = 0; p < W * H; p++) {
    if (!body[p] || seen[p]) continue;
    let n = 0, x0 = W, y0 = H, x1 = 0, y1 = 0;
    stack.push(p); seen[p] = 1;
    while (stack.length) {
      const q = stack.pop(), x = q % W, y = (q - x) / W;
      n++; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
        const xx = x + dx, yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
        const r = yy * W + xx;
        if (body[r] && !seen[r]) { seen[r] = 1; stack.push(r); }
      }
    }
    if (n / (W * H) < colors.minArea) continue;
    // a body, not a line: the desktop's violet border runs round the whole screen with the wallpaper inside it
    const bw = (x1 - x0 + 1) / W, bh = (y1 - y0 + 1) / H;
    if (bw > colors.maxW || bh > colors.maxH || n / ((x1 - x0 + 1) * (y1 - y0 + 1)) < colors.minFill) continue;
    // the face: dark pixels inside the blob's box
    let d = 0;
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) d += dark[y * W + x];
    const boxArea = (x1 - x0 + 1) * (y1 - y0 + 1);
    if (d / boxArea < colors.minFace) continue;
    if (!best || n > best.n) best = { n, x0, y0, x1, y1 };
  }
  if (!best) return null;
  const box = { x: best.x0 / W, y: best.y0 / H, w: (best.x1 - best.x0 + 1) / W, h: (best.y1 - best.y0 + 1) / H };
  const edge = best.x0 <= 1 || best.y0 <= 1 || best.x1 >= W - 2 || best.y1 >= H - 2;
  return { box, edge, area: best.n / (W * H) };
}
