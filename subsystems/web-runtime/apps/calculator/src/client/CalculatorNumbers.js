import { sessionFormatsTag } from "@appmage/app-sdk/region-formats";

/**
 * How the display writes numbers: decimal sign and digit groups of Language & Region. The model, copying and the
 * commands keep the plain form with a point ("1234.5").
 */
const known = new Map();

export function formatsLanguage() {
  return sessionFormatsTag() || globalThis.translationManager?.currentLanguage || globalThis.navigator?.language || "en";
}

function formats(language) {
  if (known.has(language)) return known.get(language);
  let made;
  try {
    const number = new Intl.NumberFormat(language, { numberingSystem: "latn", maximumFractionDigits: 1 });
    made = { number, decimal: number.formatToParts(1.5).find(part => part.type === "decimal")?.value || "." };
  } catch { return language === "en" ? { number: { format: String }, decimal: "." } : formats("en"); }
  known.set(language, made);
  return made;
}

export function decimalSign(language = formatsLanguage()) { return formats(language).decimal; }

/** A sum as the person writes it: 1234.5+2 is 1.234,5+2 in Spanish. */
export function shownSum(text, language = formatsLanguage()) {
  const { number, decimal } = formats(language);
  return String(text).replace(/(\d+)(\.?)(\d*)/gu, (_all, whole, point, rest) => `${whole.length > 3 ? number.format(BigInt(whole)) : whole}${point && decimal}${rest}`);
}

/** Text from elsewhere, written with a decimal comma where the person's region has one: "1.234,5" is 1234.5 there. */
export function plainSum(text, language = formatsLanguage()) {
  if (decimalSign(language) !== ",") return text;
  return String(text ?? "").replace(/\d{1,3}(?:[.\u00a0\u202f ]\d{3})+,\d+|\d+,\d+/gu, written => written.replace(/[^\d,]/gu, "").replace(",", "."));
}
