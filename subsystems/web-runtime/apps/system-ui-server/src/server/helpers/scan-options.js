/** Reading what `scanimage --all-options` prints about one scanner, in the words the Scanner app uses. */
const RESOLUTIONS = [75, 100, 150, 200, 300, 400, 600, 1200];
/** Paper in millimetres. "full" is all that the scanner can see. */
export const PAGE_SIZES = Object.freeze({ a4: [210, 297], letter: [215.9, 279.4], legal: [215.9, 355.6], a5: [148, 210], full: null });
const MODE_WORDS = { Color: /colou?r/iu, Gray: /gr[ae]y/iu, Lineart: /line ?art|black|binary|mono/iu };
export const isFeeder = source => /adf|feeder/iu.test(source || "");

function choices(output, name) {
  // "--mode Gray|24bit Color[Fast] [Gray]": the value in use comes after the first space with a bracket.
  const match = new RegExp(`^ +-{1,2}${name} (.+?)(?: \\[(.*)\\])?$`, "mu").exec(output);
  if (!match || match[2] === "inactive") return null;
  return { text: match[1] };
}
const listed = option => option ? option.text.split("|").filter(item => item && item !== "auto") : [];

/** The longest side the scanner can scan, in mm; null when it doesn't say it in mm. */
function reach(output, name) {
  const match = /^-?[\d.]+\.\.([\d.]+)mm/u.exec(choices(output, name)?.text || "");
  return match && Number(match[1]) > 0 ? Number(match[1]) : null;
}

export function parseScanOptions(output) {
  const modes = {}, offered = listed(choices(output, "mode"));
  // The first that fits; a mode is used for one word only ("Black & White" isn't gray, "Gray" isn't black).
  for (const [word, pattern] of Object.entries(MODE_WORDS)) {
    const found = offered.find(item => item === word) || offered.find(item => pattern.test(item) && !Object.values(modes).includes(item));
    if (found) modes[word] = found;
  }
  const resolution = choices(output, "resolution")?.text || "", range = /^([\d.]+)\.\.([\d.]+)dpi/u.exec(resolution);
  const exact = range ? null : resolution.replace(/dpi.*$/u, "").split("|").map(Number).filter(value => Number.isInteger(value) && value >= 75 && value <= 1200);
  const width = reach(output, "x"), height = reach(output, "y");
  return {
    modes, sources: listed(choices(output, "source")),
    resolutions: range ? RESOLUTIONS.filter(value => value >= Number(range[1]) && value <= Number(range[2])) : exact.length ? exact : [],
    area: width && height ? { width, height, offset: Boolean(choices(output, "l") && choices(output, "t")) } : null
  };
}

const refuse = (what, offered) => Object.assign(new Error(`The scanner has no such ${what}. It has: ${offered.join(", ")}`), { code: "SCAN_SETTING_UNSUPPORTED", what, offered });

/** The arguments for one scan. Without known options (`null`) only what every scanner has is asked for. */
export function scanArguments({ device, resolution, mode, source, pageSize = "full" }, options) {
  const args = [`--device-name=${device}`];
  // The source first: a scanner may have other modes and lengths for its feeder.
  if (source) {
    if (options && !options.sources.includes(source)) throw refuse("source", options.sources);
    args.push(`--source=${source}`);
  }
  if (options?.resolutions.length && !options.resolutions.includes(resolution)) throw refuse("resolution", options.resolutions);
  if (options && Object.keys(options.modes).length && !options.modes[mode]) throw refuse("mode", Object.keys(options.modes));
  args.push(`--mode=${options?.modes[mode] || mode}`, `--resolution=${resolution}`);
  if (options?.area) {
    const [width, height] = PAGE_SIZES[pageSize] || [Infinity, Infinity];
    if (options.area.offset) args.push("-l", "0", "-t", "0");
    args.push("-x", String(Math.min(width, options.area.width)), "-y", String(Math.min(height, options.area.height)));
  }
  return args;
}
