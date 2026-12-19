// What read_file returns for a file (2026-12-04): documents as their text (Word via mammoth,
// PDF via pdftotext), other binary files as a short note, and text capped so one huge log does
// not fill the context. Decoding a DOCX as UTF-8 gave the Assistant zip bytes, so it reached
// for `python3 -c` to unzip it -- which asks the user.
import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";

export const READ_TEXT_LIMIT = 256 * 1024; // characters returned by one read_file
const PDF_PAGES = 50;

function pdfToText(file) {
  return new Promise((resolve, reject) => {
    const child = spawn("pdftotext", ["-layout", "-l", String(PDF_PAGES), "-enc", "UTF-8", file, "-"], { stdio: ["ignore", "pipe", "pipe"] });
    const out = [];
    child.stdout.on("data", (chunk) => out.push(chunk));
    child.on("error", reject);
    child.on("close", (code) => code === 0 ? resolve(Buffer.concat(out).toString("utf8")) : reject(new Error(`pdftotext exited ${code}`)));
  });
}

async function docxToText(file) {
  const mammoth = (await import("mammoth")).default;
  return (await mammoth.extractRawText({ path: file })).value;
}

function cap(text) {
  return text.length > READ_TEXT_LIMIT ? { content: text.slice(0, READ_TEXT_LIMIT), truncated: true } : { content: text };
}

/**
 * @returns {Promise<{content?:string, format?:string, truncated?:boolean, binary?:boolean, bytes?:number, note?:string}>}
 */
export async function readForAgent(file, { pdf = pdfToText, docx = docxToText } = {}) {
  const ext = path.extname(file).toLowerCase();
  if (ext === ".docx") return { format: "docx", ...cap(await docx(file)) };
  if (ext === ".pdf") return { format: "pdf", ...cap(await pdf(file)) };
  const bytes = await fs.readFile(file);
  // A NUL in the first 8 KB: not text.
  if (bytes.subarray(0, 8192).includes(0)) {
    return { binary: true, bytes: bytes.length, note: `A binary file (${ext || "no extension"}, ${bytes.length} bytes): open it in its app, or use a tool made for this format.` };
  }
  return cap(bytes.toString("utf8"));
}
