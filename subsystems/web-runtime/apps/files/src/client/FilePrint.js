import { contractError, decodeDocument, fileTypes } from "@appmage/app-sdk";

const PICTURES = new Set(["png", "jpg", "jpeg", "webp", "gif", "bmp", "ico", "svg", "avif"]);
const IN_THEIR_APP = new Set(["pdf", "document", "spreadsheet", "presentation", "ebook", "web", "drawing", "image"]);
const MAX_FILES = 50;
const MAX_TEXT_BYTES = 2 * 1024 * 1024;
const STYLE = `.sheet { break-after: page; } .sheet:last-child { break-after: auto; }
  img { max-width: 100%; max-height: 95vh; }
  pre { margin: 0; font: 10pt monospace; white-space: pre-wrap; overflow-wrap: anywhere; tab-size: 4; }`;

/** How Files prints a file: "picture" or "text" itself, "app" in the app that opens it, or null (a video, an archive, a folder). */
export function printKind(name) {
  const { ext, kind, mime } = fileTypes.fileType(name);
  if (PICTURES.has(ext)) return "picture";
  if (IN_THEIR_APP.has(kind)) return "app";
  return mime && fileTypes.isTextMime(mime) ? "text" : null;
}

/** Prints files through the shell's print window, each on a new page. */
export class FilePrint {
  constructor(app) { this.app = app; }

  async print(paths) {
    const files = [...new Set(paths)].map((file) => ({ file, kind: printKind(file) }));
    const apart = files.some(({ kind }) => kind === "app");
    if (!files.length || files.length > MAX_FILES || files.some(({ kind }) => !kind) || (apart && files.length > 1)) throw contractError("CANNOT_PRINT", "Files prints pictures and text; a document is printed on its own, in its app");
    if (apart) {
      const reply = await this.app.rpc("DesktopAppRegistryRpc.openFile", { filePath: files[0].file });
      if (reply?.ok === false || reply?.success === false) throw contractError("OPEN_FAILED", "The app for this file did not open");
      return { printWindowOpened: false, openedInApp: true };
    }
    const page = this.app.el("div");
    for (const { file, kind } of files) {
      const sheet = this.app.el("div", "sheet");
      sheet.append(kind === "picture" ? await this.picture(file) : await this.text(file));
      page.append(sheet);
    }
    this.app._printPreview(page, STYLE);
    return { printWindowOpened: true, openedInApp: false };
  }

  async picture(file) {
    const image = this.app.el("img");
    image.src = `/api/files/stream?path=${encodeURIComponent(file)}`;
    await image.decode();   // a picture that can't be read is an error, not an empty page
    return image;
  }

  async text(file) {
    const reply = await fetch(`/api/files/stream?path=${encodeURIComponent(file)}`);
    if (!reply.ok) throw contractError("READ_FAILED", `The file could not be read (${reply.status})`);
    if (Number(reply.headers.get("content-length")) > MAX_TEXT_BYTES) {
      await reply.body?.cancel();
      throw contractError("CANNOT_PRINT", "The text is too long to print from Files");
    }
    const { text } = decodeDocument(new Uint8Array(await reply.arrayBuffer()));
    if (text.includes("\0")) throw contractError("CANNOT_PRINT", "The file holds no text");
    const block = this.app.el("pre");
    block.setAttribute("dir", "auto");
    block.textContent = text;
    return block;
  }
}
