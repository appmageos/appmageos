import { ZipPackage } from "../src/client/core/ZipPackage.js";

// Small Word documents of our own, made from a few lines of XML: what is in them is known exactly.

const NAMESPACES = Object.entries({ w: "http://schemas.openxmlformats.org/wordprocessingml/2006/main", mc: "http://schemas.openxmlformats.org/markup-compatibility/2006", r: "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
  wp: "http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing", a: "http://schemas.openxmlformats.org/drawingml/2006/main", wps: "http://schemas.microsoft.com/office/word/2010/wordprocessingShape",
  v: "urn:schemas-microsoft-com:vml", o: "urn:schemas-microsoft-com:office:office" }).map(([prefix, uri]) => `xmlns:${prefix}="${uri}"`).join(" ");
const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const escaped = text => text.replace(/&/gu, "&amp;").replace(/</gu, "&lt;");

export const paragraph = text => `<w:p><w:r><w:t xml:space="preserve">${escaped(text)}</w:t></w:r></w:p>`;
const shape = (text, number) => `<wps:wsp><wps:cNvPr id="${number + 10}" name="Box ${number}"/><wps:cNvSpPr txBox="1"/><wps:spPr><a:xfrm><a:off x="${number * 900000}" y="0"/><a:ext cx="800000" cy="300000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></wps:spPr><wps:txbx><w:txbxContent>${paragraph(text)}</w:txbxContent></wps:txbx><wps:bodyPr/></wps:wsp>`;

const anchored = (text, number) => `<mc:AlternateContent><mc:Choice Requires="wps"><w:drawing><wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="${number + 1}" behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1"><wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="column"><wp:posOffset>${number * 900000}</wp:posOffset></wp:positionH><wp:positionV relativeFrom="paragraph"><wp:posOffset>0</wp:posOffset></wp:positionV><wp:extent cx="800000" cy="300000"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:wrapNone/><wp:docPr id="${number + 1}" name="Box ${number}"/><wp:cNvGraphicFramePr/><a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape">${shape(text, 0)}</a:graphicData></a:graphic></wp:anchor></w:drawing></mc:Choice><mc:Fallback><w:pict><v:shape style="width:60pt;height:20pt"><v:textbox><w:txbxContent>${paragraph(text)}</w:txbxContent></v:textbox></v:shape></w:pict></mc:Fallback></mc:AlternateContent>`;

/** Text boxes placed over the page, all of them in one paragraph, as Word writes them: the copy for older programs is beside each. The editor keeps only the first of them. */
export const textBoxes = texts => `<w:p>${texts.map((text, number) => `<w:r><w:rPr><w:noProof/></w:rPr>${anchored(text, number)}</w:r>`).join("")}</w:p>`;

const cell = (content, width) => `<w:tc><w:tcPr><w:tcW w:w="${width}" w:type="dxa"/></w:tcPr>${content}</w:tc>`;

/** A table of rows of cells with these widths (in twentieths of a point); PLACE makes it float over the page, INDENT moves it into the margin. A cell is a text, or the XML of its paragraphs. */
export const table = (rows, widths, { place = "", indent = 0, row = "" } = {}) => `<w:tbl><w:tblPr>${place ? `<w:tblpPr w:leftFromText="180" w:rightFromText="180" ${place}/>` : ""}<w:tblW w:w="${widths.reduce((sum, width) => sum + width, 0)}" w:type="dxa"/>${indent ? `<w:tblInd w:w="${indent}" w:type="dxa"/>` : ""}</w:tblPr><w:tblGrid>${widths.map(width => `<w:gridCol w:w="${width}"/>`).join("")}</w:tblGrid>${
  rows.map(cells => `<w:tr>${row ? `<w:trPr>${row}</w:trPr>` : ""}${cells.map((content, index) => cell(content.startsWith("<w:") ? content : paragraph(content), widths[index])).join("")}</w:tr>`).join("")}</w:tbl>${paragraph("")}`;

/** A Word document with this body; PARTS are more files in it. */
export async function smallDocx(body, parts = {}) {
  const zip = new ZipPackage(), encode = text => new TextEncoder().encode(text);
  zip.set("[Content_Types].xml", encode(`${HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`));
  zip.set("_rels/.rels", encode(`${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`));
  zip.set("word/document.xml", encode(`${HEAD}<w:document ${NAMESPACES} mc:Ignorable=""><w:body>${body}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1000" w:right="1000" w:bottom="1000" w:left="1000"/></w:sectPr></w:body></w:document>`));
  for (const [name, content] of Object.entries(parts)) zip.set(name, encode(content));
  return zip.toBytes();
}
