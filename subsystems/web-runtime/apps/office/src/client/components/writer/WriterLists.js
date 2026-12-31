import { ZipPackage } from "../../core/ZipPackage.js";

/**
 * The editor gives every new bullet list the number 1 and every new numbered list the number 2, whatever these numbers
 * mean in the opened document: a numbered list could come back as bullets. New lists get a number of their own here, and
 * its definition is added to the saved file. Lists that were in the document are not touched.
 */
const NAMESPACE = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const RELATIONSHIP = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering";
const CONTENT_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml";
const BULLETS = ["•", "◦", "▪"];
const FORMATS = [["decimal", "%L."], ["lowerLetter", "%L."], ["lowerRoman", "%L."]];

/** What each list of the opened document is: Map(number, for each level whether it is a bullet). */
export function listKinds(numbering) {
  const abstract = new Map((numbering?.abstractNums || []).map(item => [item.abstractNumId, item.levels || []]));
  return new Map((numbering?.nums || []).map(item => [item.numId, new Map((abstract.get(item.abstractNumId) || []).map(level => [level.ilvl, level.numFmt === "bullet"]))]));
}

/** Did the editor start this list, with a number that is no such list in the document? */
function isWrong({ numPr, listIsBullet }, kinds) {
  if (numPr?.numId !== (listIsBullet === true ? 1 : listIsBullet === false ? 2 : null)) return false;
  const levels = kinds.get(numPr.numId);
  return !levels || (levels.has(numPr.ilvl || 0) && levels.get(numPr.ilvl || 0) !== listIsBullet);
}

/** Moves lines whose list means something else in this document to a list of the right kind. `added` keeps what was made. */
export function settleLists(view, kinds, added) {
  const wrong = [];
  view.state.doc.descendants((node, position) => {
    if (isWrong(node.attrs, kinds)) wrong.push([position, node]);
  });
  if (!wrong.length) return;
  const numberFor = (bullet) => {
    for (const [number, isBullet] of added) if (isBullet === bullet) return number;
    const number = Math.max(2, ...kinds.keys(), ...added.keys()) + 1;
    added.set(number, bullet);
    return number;
  };
  const change = view.state.tr.setMeta("addToHistory", false);
  for (const [position, node] of wrong) change.setNodeMarkup(position, undefined, { ...node.attrs, numPr: { ...node.attrs.numPr, numId: numberFor(node.attrs.listIsBullet) } });
  view.dispatch(change);
}

const levels = (bullet) => Array.from({ length: 9 }, (_, level) => {
  const [format, text] = bullet ? ["bullet", BULLETS[level % 3]] : FORMATS[level % 3];
  return `<w:lvl w:ilvl="${level}"><w:start w:val="1"/><w:numFmt w:val="${format}"/><w:lvlText w:val="${text.replace("%L", `%${level + 1}`)}"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="${720 * (level + 1)}" w:hanging="360"/></w:pPr></w:lvl>`;
}).join("");

/** The saved file with the definitions of the added lists. */
export async function defineLists(bytes, added) {
  if (!added.size) return bytes;
  const zip = ZipPackage.open(bytes);
  let xml = await zip.text("word/numbering.xml");
  if (!xml) {
    xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:numbering xmlns:w="${NAMESPACE}"></w:numbering>`;
    const types = await zip.text("[Content_Types].xml"), relations = await zip.text("word/_rels/document.xml.rels");
    if (!types.includes('"/word/numbering.xml"')) zip.set("[Content_Types].xml", types.replace("</Types>", `<Override PartName="/word/numbering.xml" ContentType="${CONTENT_TYPE}"/></Types>`));
    if (!relations.includes(RELATIONSHIP)) zip.set("word/_rels/document.xml.rels", relations.replace("</Relationships>", `<Relationship Id="rIdAppMageLists" Type="${RELATIONSHIP}" Target="numbering.xml"/></Relationships>`));
  }
  xml = xml.replace(/<w:numbering([^>]*)\/>/u, "<w:numbering$1></w:numbering>");
  let next = Math.max(-1, ...Array.from(xml.matchAll(/w:abstractNumId="(\d+)"/gu), match => Number(match[1]))) + 1;
  for (const [number, bullet] of added) {
    if (new RegExp(`<w:num [^>]*w:numId="${number}"`, "u").test(xml)) continue;
    const definition = `<w:abstractNum w:abstractNumId="${next}"><w:multiLevelType w:val="hybridMultilevel"/>${levels(bullet)}</w:abstractNum>`;
    const use = `<w:num w:numId="${number}"><w:abstractNumId w:val="${next}"/></w:num>`;
    // the format wants every definition before the first list that uses one, and those before the closing extras
    const firstUse = xml.search(/<w:num[ >]/u), end = xml.search(/<w:numIdMacAtCleanup|<\/w:numbering>/u);
    xml = firstUse < 0 ? xml.slice(0, end) + definition + use + xml.slice(end) : xml.slice(0, firstUse) + definition + xml.slice(firstUse, end) + use + xml.slice(end);
    next += 1;
  }
  zip.set("word/numbering.xml", xml);
  return zip.toBytes();
}
