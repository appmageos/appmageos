/** Small XML helpers for spreadsheet parts, which are edited as text so everything Office does not know stays as it was. */

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'" };

export function decodeXml(text) {
  return String(text ?? "").replace(/\r\n?/gu, "\n").replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/giu, (match, name) => {
    if (name[0] !== "#") return ENTITIES[name.toLowerCase()];
    const code = /^#x/iu.test(name) ? parseInt(name.slice(2), 16) : Number(name.slice(1));
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
  });
}

export function encodeXml(text) {
  return String(text ?? "").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/gu, "")
    .replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;").replace(/"/gu, "&quot;").replace(/\r/gu, "&#13;");
}

export function attributes(source) {
  const found = {};
  for (const [, name, double, single] of String(source || "").matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/gu)) found[name] = decodeXml(double ?? single);
  return found;
}

export const attributeText = (values) => Object.entries(values).filter(([, value]) => value !== undefined && value !== null).map(([name, value]) => ` ${name}="${encodeXml(value)}"`).join("");

/** Elements of this name, prefix or not, as [{ xml, attrs, inner, index }]. Not for elements that nest inside themselves. */
export function elements(xml, name) {
  const found = [];
  const pattern = new RegExp(`<((?:\\w+:)?${name})(\\s[^>]*?)?(?:/>|>([\\s\\S]*?)</\\1>)`, "gu");
  for (const match of String(xml || "").matchAll(pattern)) found.push({ xml: match[0], attrs: attributes(match[2]), inner: match[3] ?? "", index: match.index });
  return found;
}

export const element = (xml, name) => elements(xml, name)[0] || null;

/** The text of a <si> or <is>: its runs joined, without phonetic hints. */
export function stringItemText(inner) {
  const text = elements(String(inner || "").replace(/<((?:\w+:)?rPh)\b[\s\S]*?<\/\1>/gu, ""), "t").map(item => decodeXml(item.inner)).join("");
  return text.replace(/_x([0-9a-f]{4})_/giu, (_, code) => String.fromCharCode(parseInt(code, 16)));
}
