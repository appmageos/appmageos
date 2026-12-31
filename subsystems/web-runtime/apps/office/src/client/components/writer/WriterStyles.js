import { ZipPackage } from "../../core/ZipPackage.js";

/**
 * The looks of headings and titles for documents that don't define them: new ones, and files of programs that leave them
 * out. Without a definition a heading looks like any other line, here and in every other app.
 * Sizes are half points and spaces twentieths of a point, as in the file.
 */
const LOOKS = Object.freeze([
  { id: "Title", name: "Title", size: 52, before: 0, after: 120, priority: 10 },
  { id: "Heading1", name: "heading 1", size: 36, before: 360, after: 80, level: 0, priority: 9 },
  { id: "Heading2", name: "heading 2", size: 30, before: 280, after: 80, level: 1, priority: 9 },
  { id: "Heading3", name: "heading 3", size: 26, before: 240, after: 60, level: 2, priority: 9 },
  { id: "Heading4", name: "heading 4", size: 24, before: 200, after: 40, level: 3, priority: 9 },
  { id: "Heading5", name: "heading 5", size: 22, before: 180, after: 40, level: 4, priority: 9 },
  { id: "Heading6", name: "heading 6", size: 21, before: 160, after: 40, level: 5, priority: 9 },
]);
const NAMESPACE = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const RELATIONSHIP = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles";
const CONTENT_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml";
const NORMAL = Object.freeze({ styleId: "Normal", type: "paragraph", name: "Normal", default: true, qFormat: true, uiPriority: 0 });
const forEditor = ({ id, name, size, before, after, level, priority }) => ({ styleId: id, type: "paragraph", name, basedOn: "Normal", next: "Normal", qFormat: true, uiPriority: priority,
  rPr: { fontSize: size, bold: true }, pPr: { spaceBefore: before, spaceAfter: after, keepNext: true, ...(level === undefined ? {} : { outlineLevel: level }) } });
const forFile = ({ id, name, size, before, after, level, priority }, base) => `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${name}"/><w:basedOn w:val="${base}"/><w:next w:val="${base}"/><w:uiPriority w:val="${priority}"/><w:qFormat/>`
  + `<w:pPr><w:keepNext/><w:spacing w:before="${before}" w:after="${after}"/>${level === undefined ? "" : `<w:outlineLvl w:val="${level}"/>`}</w:pPr><w:rPr><w:b/><w:bCs/><w:sz w:val="${size}"/><w:szCs w:val="${size}"/></w:rPr></w:style>`;

/** The styles of a new document. */
export const newStyles = () => [{ ...NORMAL }, ...LOOKS.map(forEditor)];

/** What the document calls this style. The name is the same everywhere, the id isn't: "heading 1" can be "berschrift1". */
const styleNamed = (styles, look) => styles.find(style => style.styleId === look.id) || styles.find(style => style.type === "paragraph" && style.name?.toLowerCase() === look.name.toLowerCase());

/** The level of a heading by its style, 0 for other text. */
export function headingLevel(document, styleId) {
  if (!styleId) return 0;
  const name = document?.package?.styles?.styles?.find(style => style.styleId === styleId)?.name || "";
  return Number(/^heading ?([1-6])$/iu.exec(name)?.[1] || /^Heading([1-6])$/iu.exec(styleId)?.[1] || 0);
}

/** The id of this style in the open document, which gets it when it has none. The editor reads a new list, never a changed one. */
export function ensureStyle(document, id) {
  const styles = document?.package?.styles, look = LOOKS.find(item => item.id === id);
  const known = styles?.styles || [];
  if (!document?.package || !look) return id;
  const own = styleNamed(known, look);
  if (own) return own.styleId;
  const hasNormal = known.some(style => style.styleId === "Normal" || style.type === "paragraph" && style.default);
  document.package.styles = { ...styles, styles: [...(hasNormal ? [] : [{ ...NORMAL }]), ...known, forEditor(look)] };
  return id;
}

/** The saved file with the definitions of the styles its lines use and it doesn't have. */
export async function defineStyles(bytes, view) {
  const used = new Set();
  view?.state.doc.descendants(node => { if (node.isTextblock) used.add(node.attrs.styleId); });
  if (!LOOKS.some(({ id }) => used.has(id))) return bytes;
  const zip = ZipPackage.open(bytes), had = await zip.text("word/styles.xml");
  const xml = had || `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:styles xmlns:w="${NAMESPACE}"></w:styles>`;
  const missing = LOOKS.filter(({ id }) => used.has(id) && !xml.includes(`w:styleId="${id}"`));
  if (!missing.length) return bytes;
  if (!had) {
    const types = await zip.text("[Content_Types].xml"), relations = await zip.text("word/_rels/document.xml.rels") || `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>`;
    if (!types.includes('"/word/styles.xml"')) zip.set("[Content_Types].xml", types.replace("</Types>", `<Override PartName="/word/styles.xml" ContentType="${CONTENT_TYPE}"/></Types>`));
    if (!relations.includes(`"${RELATIONSHIP}"`)) zip.set("word/_rels/document.xml.rels", relations.replace(/<Relationships([^>]*)\/>/u, "<Relationships$1></Relationships>").replace("</Relationships>", `<Relationship Id="rIdAppMageStyles" Type="${RELATIONSHIP}" Target="styles.xml"/></Relationships>`));
  }
  const known = xml.match(/<w:style [^>]*w:default="1"[^>]*>/gu)?.find(tag => tag.includes('w:type="paragraph"'))?.match(/w:styleId="([^"]+)"/u)?.[1];
  // without a style for normal text, programs take another one for it
  const normal = known || xml.includes('w:styleId="Normal"') ? "" : '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>';
  const looks = missing.map(look => forFile(look, known || "Normal")).join("");
  zip.set("word/styles.xml", xml.replace(/<w:styles([^>]*)\/>/u, "<w:styles$1></w:styles>").replace("</w:styles>", () => `${normal}${looks}</w:styles>`));
  return zip.toBytes();
}
