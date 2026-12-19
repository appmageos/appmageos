// What a wallpaper looks like, measured from its pixels, and how well it fits what a person asked
// for ("something calm and dark", "bright and colourful", "a blue space one").
//
// 2026-12-09: "Change my wallpaper to something calm and dark" put a light picture on screen --
// the change took no description at all, so the Assistant picked blind and then explained its
// own internals. Every candidate is now measured (mean luminance, contrast, colourfulness, hue)
// and the request is read into constraints; only pictures that meet them are chosen.
//
// Pure functions: no I/O. WallpaperLibrary decodes pictures and caches these traits.

/** Width and height of the thumbnail every picture is measured at (16:9). */
export const SAMPLE_WIDTH = 48;
export const SAMPLE_HEIGHT = 27;

// Below / above these mean luma (0..1) a picture reads as dark / light.
const DARK_MAX = 0.3;
const LIGHT_MIN = 0.55;
// "Bright" is looser than "light": a well-lit picture, not necessarily a pale one.
const BRIGHT_MIN = 0.45;
// Hasler-Suesstrunk colourfulness: <15 not colourful, 33 moderately, 59 quite, 82 highly.
const CALM_MAX_COLOURFULNESS = 40;
const CALM_MAX_CONTRAST = 0.24;
const VIVID_MIN_COLOURFULNESS = 50;
const MONO_MAX_COLOURFULNESS = 12;
// A hue names the picture when it holds this share of its chroma.
const HUE_MIN_SHARE = 0.25;
// Below this luma spread a picture is one flat colour (a placeholder, not a wallpaper) and is
// chosen only when a plain/solid background is asked for.
const FLAT_MAX_CONTRAST = 0.02;

const HUES = [
  ["red", 345, 15], ["orange", 15, 45], ["yellow", 45, 70], ["green", 70, 165],
  ["teal", 165, 195], ["blue", 195, 255], ["purple", 255, 290], ["pink", 290, 345],
];
const WARM = new Set(["red", "orange", "yellow", "pink"]);
const COOL = new Set(["green", "teal", "blue", "purple"]);

function hueName(deg) {
  for (const [name, from, to] of HUES) {
    if (from > to ? (deg >= from || deg < to) : (deg >= from && deg < to)) return name;
  }
  return "red";
}

const round = (n, digits = 3) => Math.round(n * 10 ** digits) / 10 ** digits;
const hex = (r, g, b) => `#${[r, g, b].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join("")}`;

/**
 * Measures packed RGB24 pixels.
 * @param {Uint8Array|Buffer} rgb
 * @returns {{luminance:number, contrast:number, colourfulness:number, saturation:number,
 *   hues:Record<string,number>, colours:string[]}}
 */
export function analyzePixels(rgb) {
  const count = Math.floor((rgb?.length || 0) / 3);
  if (!count) throw new Error("no pixels to measure");
  let lumSum = 0; let lumSq = 0; let satSum = 0;
  let rgSum = 0; let rgSq = 0; let ybSum = 0; let ybSq = 0;
  const hueWeight = {}; let chromaTotal = 0;
  const buckets = new Map();
  for (let i = 0; i < count; i += 1) {
    const r = rgb[i * 3]; const g = rgb[i * 3 + 1]; const b = rgb[i * 3 + 2];
    const y = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    lumSum += y; lumSq += y * y;
    const max = Math.max(r, g, b); const min = Math.min(r, g, b); const chroma = max - min;
    satSum += max ? chroma / max : 0;
    const rg = r - g; const yb = 0.5 * (r + g) - b;
    rgSum += rg; rgSq += rg * rg; ybSum += yb; ybSq += yb * yb;
    if (chroma > 20) {
      let h;
      if (max === r) h = 60 * (((g - b) / chroma) % 6);
      else if (max === g) h = 60 * ((b - r) / chroma + 2);
      else h = 60 * ((r - g) / chroma + 4);
      if (h < 0) h += 360;
      const name = hueName(h);
      hueWeight[name] = (hueWeight[name] || 0) + chroma;
      chromaTotal += chroma;
    }
    const key = ((r >> 6) << 4) | ((g >> 6) << 2) | (b >> 6);
    const bucket = buckets.get(key) || { n: 0, r: 0, g: 0, b: 0 };
    bucket.n += 1; bucket.r += r; bucket.g += g; bucket.b += b;
    buckets.set(key, bucket);
  }
  const luminance = lumSum / count;
  const contrast = Math.sqrt(Math.max(0, lumSq / count - luminance * luminance));
  const rgMean = rgSum / count; const ybMean = ybSum / count;
  const rgStd = Math.sqrt(Math.max(0, rgSq / count - rgMean * rgMean));
  const ybStd = Math.sqrt(Math.max(0, ybSq / count - ybMean * ybMean));
  const colourfulness = Math.sqrt(rgStd ** 2 + ybStd ** 2) + 0.3 * Math.sqrt(rgMean ** 2 + ybMean ** 2);
  const hues = Object.fromEntries(Object.entries(hueWeight)
    .map(([name, w]) => [name, round(chromaTotal ? w / chromaTotal : 0, 2)])
    .sort((a, b) => b[1] - a[1]));
  const colours = [...buckets.values()].sort((a, b) => b.n - a.n).slice(0, 3).map((k) => hex(k.r / k.n, k.g / k.n, k.b / k.n));
  return {
    luminance: round(luminance), contrast: round(contrast), colourfulness: round(colourfulness, 1),
    saturation: round(satSum / count), hues, colours,
  };
}

/** Plain words for measured traits: dark/light, calm/vivid, colour names, warm/cool. */
export function describeTraits(t) {
  if (!t) return [];
  const words = [];
  if (t.luminance < DARK_MAX) words.push("dark");
  else if (t.luminance > LIGHT_MIN) words.push("light", "bright");
  else if (t.luminance > BRIGHT_MIN) words.push("bright");
  else words.push("medium");
  if (isCalm(t)) words.push("calm");
  if (isFlat(t)) words.push("plain");
  if (t.colourfulness >= VIVID_MIN_COLOURFULNESS) words.push("colourful");
  if (t.colourfulness < MONO_MAX_COLOURFULNESS) words.push("monochrome");
  else {
    const named = Object.entries(t.hues || {}).filter(([, share]) => share >= HUE_MIN_SHARE).map(([name]) => name);
    words.push(...named);
    const warm = named.filter((n) => WARM.has(n)).length; const cool = named.filter((n) => COOL.has(n)).length;
    if (warm > cool) words.push("warm"); else if (cool > warm) words.push("cool");
  }
  return words;
}

function isFlat(t) {
  return t.contrast < FLAT_MAX_CONTRAST;
}

function isCalm(t) {
  return t.colourfulness < CALM_MAX_COLOURFULNESS && t.contrast < CALM_MAX_CONTRAST;
}

// --- reading a description -------------------------------------------------------------------

const TONE = {
  dark: ["dark", "darker", "darkest", "dim", "night", "nighttime", "moody", "black", "shadowy", "deep", "low-light"],
  light: ["light", "lighter", "white", "airy", "pale", "pastel"],
  bright: ["bright", "brighter", "brightest", "sunny", "daylight", "luminous", "brilliant"],
};
const ENERGY = {
  calm: ["calm", "calming", "peaceful", "relaxing", "relaxed", "serene", "soft", "muted", "minimal", "minimalist", "subtle", "quiet", "gentle", "soothing", "tranquil", "pastel", "simple", "zen", "chill"],
  vivid: ["vivid", "colourful", "colorful", "vibrant", "bold", "energetic", "saturated", "lively", "punchy", "rainbow", "intense", "striking", "neon", "loud", "popping"],
};
const COLOUR_WORDS = {
  red: ["red", "crimson", "scarlet", "maroon"], orange: ["orange", "amber"], yellow: ["yellow", "gold", "golden"],
  green: ["green", "emerald", "lime", "olive"], teal: ["teal", "cyan", "turquoise", "aqua"],
  blue: ["blue", "navy", "azure", "cobalt", "indigo"], purple: ["purple", "violet", "lavender", "magenta"], pink: ["pink", "rose"],
  warm: ["warm"], cool: ["cool", "cold", "icy"], monochrome: ["monochrome", "grey", "gray", "greyscale", "grayscale", "black-and-white"],
};
/** Subjects, with the words that name them in file names and online tags. */
export const SUBJECTS = {
  nature: ["nature", "forest", "forests", "tree", "trees", "mountain", "mountains", "lake", "river", "landscape", "landscapes", "field", "flower", "flowers", "leaves", "jungle", "valley", "waterfall", "hills", "meadow", "garden", "desert", "snow", "sunset", "sunrise"],
  ocean: ["ocean", "sea", "beach", "waves", "wave", "coast", "underwater", "shore", "island"],
  space: ["space", "galaxy", "galaxies", "stars", "star", "nebula", "planet", "planets", "cosmos", "universe", "moon", "astronomy", "milky"],
  city: ["city", "cities", "urban", "skyline", "street", "streets", "buildings", "building", "architecture", "cityscape", "downtown"],
  abstract: ["abstract", "geometric", "geometry", "pattern", "patterns", "shapes", "gradient", "fractal", "lines", "texture"],
  animals: ["animal", "animals", "cat", "cats", "dog", "dogs", "bird", "birds", "wildlife"],
  sky: ["sky", "clouds", "cloud", "aurora"],
};
const SUBJECT_OF = new Map(Object.entries(SUBJECTS).flatMap(([subject, words]) => words.map((w) => [w, subject])));
const STOPWORDS = new Set(("a an the and or but with without to of for in on at by my me i it its this that some something "
  + "one ones thing kind sort type style look looking feel feeling vibe vibes ish please could would can you "
  + "change set make put switch give new another different wallpaper wallpapers background backgrounds picture pictures "
  + "image images photo photos desktop screen pic like more very really quite bit little nice good pretty beautiful "
  + "cool-looking lovely now instead") .split(/\s+/u));

const PLAIN_WORDS = new Set(["plain", "solid", "flat", "blank", "uniform"]);
const lookup = (table) => new Map(Object.entries(table).flatMap(([key, words]) => words.map((w) => [w, key])));
const TONE_OF = lookup(TONE);
const ENERGY_OF = lookup(ENERGY);
const COLOUR_OF = lookup(COLOUR_WORDS);

/** Words of a file name or tag list, lower-case, split on separators and camelCase. */
export function wordsOf(text) {
  return String(text || "")
    .replace(/([a-z])([A-Z])/gu, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter((w) => w.length > 1 && !/^\d+$/u.test(w));
}

/** Tags for a picture's own words (file name, online tags): the words plus their subjects. */
export function tagsFromWords(words) {
  const out = new Set();
  for (const w of words.flatMap(wordsOf)) {
    out.add(w);
    if (SUBJECT_OF.has(w)) out.add(SUBJECT_OF.get(w));
  }
  return [...out];
}

/**
 * Reads "something calm and dark" into what a picture must be.
 * "bright" is a well-lit picture (looser than "light"); "pastel" is light and calm.
 * @returns {{tone:string|null, energy:string|null, colours:string[], subjects:string[], words:string[], text:string}}
 */
export function parseDescription(text) {
  const raw = String(text || "").toLowerCase().replace(/black and white/gu, "black-and-white");
  const want = { tone: null, energy: null, colours: [], subjects: [], words: [], plain: false, text: String(text || "").trim() };
  for (const word of raw.split(/[^a-z-]+/u).filter(Boolean)) {
    let known = false;
    if (PLAIN_WORDS.has(word)) { want.plain = true; want.energy = want.energy || "calm"; known = true; }
    if (TONE_OF.has(word)) { want.tone = TONE_OF.get(word); known = true; }
    if (ENERGY_OF.has(word)) { want.energy = ENERGY_OF.get(word); known = true; }
    if (COLOUR_OF.has(word) && !["black", "white"].includes(word)) {
      const c = COLOUR_OF.get(word);
      if (!want.colours.includes(c)) want.colours.push(c);
      known = true;
    }
    if (SUBJECT_OF.has(word)) {
      const s = SUBJECT_OF.get(word);
      if (!want.subjects.includes(s)) want.subjects.push(s);
      if (word !== s) want.words.push(word);
      known = true;
    }
    if (!known && !STOPWORDS.has(word) && word.length > 2) want.words.push(word);
  }
  return want;
}

/** True when the description asks for nothing measurable or nameable. */
export function isEmptyWant(want) {
  return !want || (!want.plain && !want.tone && !want.energy && !want.colours.length && !want.subjects.length && !want.words.length);
}

/** Search words for an online collection: the subjects and other words, never tone/colour. */
export function queryWords(want) {
  return [...new Set([...want.subjects, ...want.words])].join(" ");
}

const clamp01 = (n) => Math.max(0, Math.min(1, n));

/**
 * How one picture fits: every asked-for trait is a requirement (`unmet` lists the misses) and
 * `score` ranks the ones that pass (closer to the extreme of what was asked scores higher).
 * Free words (not a known trait or subject) only add to the score.
 * @param {{traits:object, tags?:string[]}} candidate
 */
export function scoreCandidate(candidate, want) {
  const t = candidate.traits;
  const tags = new Set(candidate.tags || []);
  const met = []; const unmet = []; let score = 0;
  const check = (name, ok, closeness) => { (ok ? met : unmet).push(name); score += clamp01(closeness); };
  if (!t) return { met, unmet: ["measured"], score: 0 };
  check(want.plain ? "plain" : "a picture", want.plain ? isFlat(t) : !isFlat(t), 0);
  if (want.tone === "dark") check("dark", t.luminance < DARK_MAX, (0.5 - t.luminance) / 0.5);
  if (want.tone === "light") check("light", t.luminance > LIGHT_MIN, (t.luminance - 0.3) / 0.6);
  if (want.tone === "bright") check("bright", t.luminance > BRIGHT_MIN, (t.luminance - 0.25) / 0.6);
  if (want.energy === "calm") check("calm", isCalm(t), 1 - t.colourfulness / 80 - t.contrast);
  if (want.energy === "vivid") check("colourful", t.colourfulness >= VIVID_MIN_COLOURFULNESS, t.colourfulness / 100);
  const traitWords = new Set(describeTraits(t));
  for (const c of want.colours) {
    const share = c === "monochrome" ? (t.colourfulness < MONO_MAX_COLOURFULNESS ? 1 : 0)
      : c === "warm" || c === "cool" ? (traitWords.has(c) ? 1 : 0) : (t.hues?.[c] || 0);
    check(c, traitWords.has(c), share);
  }
  for (const s of want.subjects) check(s, tags.has(s), tags.has(s) ? 1 : 0);
  const wordHits = want.words.filter((w) => tags.has(w));
  score += wordHits.length * 0.5;
  return { met: [...met, ...wordHits], unmet, missingWords: want.words.filter((w) => !tags.has(w)), score: round(score) };
}

/**
 * Ranks candidates against a description and picks among the best few, never `current`.
 * @param {Array<{picture:string, traits:object, tags?:string[]}>} candidates
 * @param {ReturnType<typeof parseDescription>} want
 * @returns {{pick:object|null, ranked:object[], closest:object|null}}
 */
export function chooseMatch(candidates, want, { current = null, top = 3, random = Math.random } = {}) {
  const scored = candidates.filter((c) => c?.traits).map((c) => ({ ...c, fit: scoreCandidate(c, want) }));
  const byScore = (a, b) => b.fit.score - a.fit.score;
  const passing = scored.filter((c) => c.fit.unmet.length === 0).sort(byScore);
  const fresh = passing.filter((c) => c.picture !== current);
  const pool = (fresh.length ? fresh : passing).slice(0, top);
  const closest = [...scored].sort((a, b) => a.fit.unmet.length - b.fit.unmet.length || byScore(a, b))[0] || null;
  return { pick: pool.length ? pool[Math.floor(random() * pool.length)] : null, ranked: passing, closest };
}
