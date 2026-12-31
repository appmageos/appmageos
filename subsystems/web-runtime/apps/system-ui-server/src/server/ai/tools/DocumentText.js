// What read_file returns for a file (2026-12-04): documents as their text (Word via mammoth,
// PDF via pdftotext), other binary files as a short note, and text capped so one huge log does
// not fill the context. Decoding a DOCX as UTF-8 gave the Assistant zip bytes, so it reached
// for `python3 -c` to unzip it -- which asks the user.
import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { childEnvironment } from "../../../../../user-session-server/src/runtime-kit/ChildEnvironment.js";
import { childInput } from "../../../../../user-session-server/src/runtime-kit/ChildInput.js";

export const READ_TEXT_LIMIT = 256 * 1024; // characters returned by one read_file
const PDF_PAGES = 50;

function pdfToText(file, bytes = null) {
  return new Promise((resolve, reject) => {
    const child = spawn("pdftotext", ["-layout", "-l", String(PDF_PAGES), "-enc", "UTF-8", bytes ? "-" : file, "-"], { env: childEnvironment(), stdio: [bytes ? "pipe" : "ignore", "pipe", "pipe"] });
    childInput(child)?.end(bytes); // it stops reading once it has its pages
    const out = [];
    child.stdout.on("data", (chunk) => out.push(chunk));
    child.on("error", reject);
    child.on("close", (code) => code === 0 ? resolve(Buffer.concat(out).toString("utf8")) : reject(new Error(`pdftotext exited ${code}`)));
  });
}

async function docxToText(file, bytes = null) {
  const mammoth = (await import("mammoth")).default;
  return (await mammoth.extractRawText(bytes ? { buffer: bytes } : { path: file })).value;
}

function cap(text) {
  return text.length > READ_TEXT_LIMIT ? { content: text.slice(0, READ_TEXT_LIMIT), truncated: true } : { content: text };
}

/**
 * @param {string} file
 * @param {{ bytes?: Buffer }} [options]  its content, when the caller already opened it
 * @returns {Promise<{content?:string, format?:string, truncated?:boolean, binary?:boolean, bytes?:number, note?:string}>}
 */
export async function readForAgent(file, { pdf = pdfToText, docx = docxToText, bytes: given = null } = {}) {
  const ext = path.extname(file).toLowerCase();
  if (ext === ".docx") return { format: "docx", ...cap(await docx(file, given)) };
  if (ext === ".pdf") return { format: "pdf", ...cap(await pdf(file, given)) };
  const bytes = given || await fs.readFile(file);
  // A NUL in the first 8 KB: not text.
  if (bytes.subarray(0, 8192).includes(0)) {
    return { binary: true, bytes: bytes.length, note: `A binary file (${ext || "no extension"}, ${bytes.length} bytes): open it in its app, or use a tool made for this format.` };
  }
  return cap(bytes.toString("utf8"));
}
