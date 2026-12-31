import { ZipPackage } from "../../core/ZipPackage.js";

const RELATIONS = "word/_rels/document.xml.rels", TYPES = "[Content_Types].xml";
const WORD = "application/vnd.openxmlformats-officedocument.wordprocessingml", MICROSOFT = "http://schemas.microsoft.com/office";
/** The parts of a Word file that hold comments: how the document refers to each, its type and its usual name. */
const PARTS = {
  comments: ["http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments", `${WORD}.comments+xml`],
  commentsExtended: [`${MICROSOFT}/2011/relationships/commentsExtended`, `${WORD}.commentsExtended+xml`],
  commentsIds: [`${MICROSOFT}/2016/09/relationships/commentsIds`, `${WORD}.commentsIds+xml`],
  commentsExtensible: [`${MICROSOFT}/2018/08/relationships/commentsExtensible`, `${WORD}.commentsExtensible+xml`]
};

/** The comments as one text, to see whether the person changed any. */
export const commentsKey = comments => JSON.stringify(comments || []);

/**
 * Puts the comments into a saved Word file: the editor writes only where they belong in the text. `parts` holds the XML
 * of each part by name; a part without XML is taken out of the file.
 */
export async function writeComments(bytes, parts) {
  const zip = ZipPackage.open(bytes);
  let types = await zip.text(TYPES), relations = await zip.text(RELATIONS);
  for (const [name, [relation, type]] of Object.entries(PARTS)) {
    const known = (relations.match(/<Relationship [^>]*>/gu) || []).find(item => item.includes(`"${relation}"`));
    const target = /Target="([^"]+)"/u.exec(known || "")?.[1] || `${name}.xml`, part = target.startsWith("/") ? target.slice(1) : `word/${target}`;
    if (parts[name]) {
      zip.set(part, parts[name]);
      if (!known) relations = relations.replace("</Relationships>", `<Relationship Id="rIdAppMage-${name}" Type="${relation}" Target="${target}"/></Relationships>`);
      if (!types.includes(`"/${part}"`)) types = types.replace("</Types>", `<Override PartName="/${part}" ContentType="${type}"/></Types>`);
    } else if (known) {
      zip.remove(part);
      relations = relations.replace(known, "");
      types = types.replace((types.match(/<Override [^>]*>/gu) || []).find(item => item.includes(`"/${part}"`)) || "", "");
    }
  }
  zip.set(RELATIONS, relations);
  zip.set(TYPES, types);
  return zip.toBytes();
}
