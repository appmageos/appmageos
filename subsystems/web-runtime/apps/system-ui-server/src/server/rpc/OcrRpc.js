// Local, offline text recognition (Tesseract) for screenshots, Quick Look and any image.
import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";
import { resolveHomeFile, runTool, parseTesseractTsv } from "../helpers/capture-files.js";

const IMAGE = /\.(png|jpe?g|webp|bmp|tiff?|gif|pnm|pbm|pgm|ppm)$/i;

export default class OcrRpc extends BaseRpc {
  static ownerApps = ["org.appmage.Screenshot", "org.appmage.Files"];

  @rpcMethod({ paths: { path: "read" }, permission: "system-only",
    risk: "read", everyday: true,
    description: "Read the text in an image file in your home folder (a screenshot, a photo of a page), locally and offline. Returns the text, and each line with its box in image pixels so it can be selected. To copy it, put the text on the clipboard.",
    intents: ["copy the text in this screenshot", "what does this image say", "read the text in the picture", "extract text from image", "ocr"],
    example: { path: "/home/me/Pictures/Screenshots/Screenshot_2026-12-06_10-00-00.png" },
    schema: z.object({
      path: z.string().min(2).max(4096),
      lang: z.string().regex(/^[a-z_]{3,16}(\+[a-z_]{3,16}){0,3}$/).default("eng")
    }).strict()
  })
  async recognize({ path, lang = "eng" }) {
    const identity = await this.appServer.getService("OSIdentityService");
    const home = identity.requireCurrentUser().home;
    let file;
    try {
      file = await resolveHomeFile(path, home);
    } catch (error) {
      return { success: false, code: error.code, error: error.message };
    }
    if (!IMAGE.test(file)) return { success: false, code: "NOT_AN_IMAGE", error: "Text can be read only from an image file (PNG, JPEG, WebP, TIFF, BMP, GIF)" };
    const started = Date.now();
    try {
      // psm 3: automatic page layout, as a screenshot has columns, menus and paragraphs
      const tsv = await runTool("tesseract", [file, "-", "-l", lang, "--psm", "3", "tsv"], { timeoutMs: 60000 });
      const { text, lines } = parseTesseractTsv(tsv);
      return { success: true, path: file, text, lines, lineCount: lines.length, empty: !text.trim(), ms: Date.now() - started };
    } catch (error) {
      const code = error.code === "TOOL_UNAVAILABLE" ? "OCR_UNAVAILABLE" : "OCR_FAILED";
      return { success: false, code, error: code === "OCR_UNAVAILABLE" ? "Text recognition (tesseract) is not installed on this system" : error.message };
    }
  }
}
