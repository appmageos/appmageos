import { contractError, path } from "@appmage/app-sdk";
import { base64ToBytes, bytesToBase64, digestBytes, formatOf } from "./OfficeFormats.js";

const VERIFIED_WRITE_BYTES = 8 * 1024 * 1024;   // the limit of one verified write; larger files go up in pieces
const PIECE_BYTES = 1024 * 1024;

/**
 * Reads and writes the files behind Office's tabs. A read returns every byte or fails; a write puts the complete new
 * file in place of the old one in one step and checks it, so a full disk or a crash leaves the old file.
 */
export class OfficeDocumentFiles {
  constructor(app) { this.app = app; }

  async read(filePath) {
    const base64 = await this.app.readDocumentFile(filePath, "base64");
    const bytes = base64ToBytes(base64);
    const info = await this.app.rpc("FileManagerRpc.getFileMetadata", { filePath }).catch(() => null);
    if (Number.isFinite(info?.size) && info.size !== bytes.length) throw contractError("DOCUMENT_READ_FAILED", "The file was not read completely");
    const mode = typeof info?.permissionsOctal === "string" ? Number.parseInt(info.permissionsOctal, 8) : null;
    return { base64, bytes, writable: mode === null || Number.isNaN(mode) || (mode & 0o200) !== 0 };
  }

  /** Is the file on disk still the one that was opened or last saved? A file that is gone counts as unchanged. */
  async isUnchanged(filePath, baseline) {
    let onDisk;
    try {
      onDisk = await this.app.rpc("FileManagerRpc.getFileDigest", { filePath });
    } catch {
      const info = await this.app.rpc("FileManagerRpc.getFileMetadata", { filePath }).catch(() => null);
      if (!info) return { unchanged: true, exists: false };
      return { unchanged: await this.app.readDocumentFile(filePath, "base64") === baseline, exists: true };
    }
    return { unchanged: onDisk?.sha256 === await digestBytes(base64ToBytes(baseline)), exists: true };
  }

  /** Writes the whole file and returns its digest, or throws and leaves what was there. */
  async write(filePath, bytes, { createOnly = false } = {}) {
    const expectedSha256 = await digestBytes(bytes);
    let written;
    if (!bytes.length) {
      if (createOnly && await this.app.rpc("FileManagerRpc.getFileMetadata", { filePath }).catch(() => null)) throw contractError("FILE_EXISTS", "The destination already exists");
      written = { ...await this.app.rpc("FileManagerRpc.writeFile", { filePath, content: "", encoding: "utf8" }), sha256: expectedSha256, bytes: 0 };
    } else if (bytes.length <= VERIFIED_WRITE_BYTES) {
      written = await this.app.rpc("FileManagerRpc.writeFileVerified", { filePath, contentBase64: bytesToBase64(bytes), expectedSha256, ...(createOnly ? { createOnly: true } : {}) });
    } else {
      written = await this._upload(filePath, bytes, expectedSha256, createOnly);
    }
    if (written?.success !== true || written.sha256 !== expectedSha256 || written.bytes !== bytes.length) throw contractError("WRITE_FAILED", "The saved file could not be confirmed");
    return expectedSha256;
  }

  async _upload(filePath, bytes, expectedSha256, createOnly) {
    const { uploadId } = await this.app.rpc("FileManagerRpc.beginUpload", { filePath, createOnly, maxBytes: bytes.length, expectedBytes: bytes.length });
    try {
      for (let offset = 0, index = 0; offset < bytes.length; offset += PIECE_BYTES, index += 1) {
        const piece = bytes.subarray(offset, offset + PIECE_BYTES);
        await this.app.rpc("FileManagerRpc.appendUpload", { uploadId, index, contentBase64: bytesToBase64(piece), chunkSha256: await digestBytes(piece) });
      }
      return await this.app.rpc("FileManagerRpc.finishUpload", { uploadId, expectedBytes: bytes.length, expectedSha256 });
    } catch (error) {
      await this.app.rpc("FileManagerRpc.abortUpload", { uploadId }).catch(() => {});
      throw error;
    }
  }

  /** Why a file was not saved, in words that say what to do. */
  explain(error, filePath) {
    const code = String(error?.code || error?.data?.code || ""), message = String(error?.message || "");
    const is = (codes, words) => codes.includes(code) || words.test(message);
    const t = (text, values) => this.app.t(text, values);
    const name = path.basename(filePath || "") || t("Document");
    if (error?.explained) return error.explained;
    if (is(["NO_SPACE", "ENOSPC", "EDQUOT"], /ENOSPC|EDQUOT|no space|free disk space/iu)) return t("“{name}” was not saved: the disk is full. Free some space and save again. Your changes are still open.", { name });
    if (is(["READ_ONLY_FILESYSTEM", "EROFS"], /EROFS|read-only/iu)) return t("“{name}” was not saved: this place is read-only. Use Save As to save it in another folder. Your changes are still open.", { name });
    if (is(["PARENT_NOT_WRITABLE", "EACCES", "EPERM", "PATH_DENIED"], /EACCES|EPERM|permission denied|cannot be written/iu)) return t("“{name}” was not saved: you are not allowed to change files here. Use Save As to save it in another folder. Your changes are still open.", { name });
    if (is(["FILE_EXISTS"], /already exists/iu)) return t("“{name}” was not saved: a file with this name already exists. Choose another name.", { name });
    if (code === "PATH_OUTSIDE_HOME") return t("“{name}” was not saved: a file this large can only be saved inside your home folder. Use Save As. Your changes are still open.", { name });
    if (code === "DOCUMENT_CHANGING") return t("“{name}” was not saved because it was still changing. Stop typing for a moment and save again.", { name });
    if (code === "CELL_IN_ARRAY_FORMULA") return t("“{name}” was not saved: cell {cell} belongs to an array formula, which can only be changed as a whole. Undo the change to that cell and save again.", { name, cell: error.cell || "" });
    return t("“{name}” was not saved. Your changes are still open: try again, or use Save As to save them somewhere else.", { name });
  }

  /** Why a file cannot be shown, for the page shown in its place. */
  explainUnopened(error, filePath) {
    const t = (text, values) => this.app.t(text, values);
    const extension = path.extname(filePath || "").toLowerCase();
    switch (error?.code) {
      case "DOCUMENT_ENCRYPTED": return t("This file is protected with a password. Office can't open protected files yet.");
      case "DOCUMENT_TOO_LARGE": return t("This file is too large for Office.");
      case "DOCUMENT_EMPTY": return t("This file is empty: it has 0 bytes, so there is no document in it.");
      case "DOCUMENT_UNSUPPORTED": return formatOf(filePath).opens ? t("What is in this file does not match its name, so Office can't open it.") : t("Office can't open {extension} files yet.", { extension });
      case "DOCUMENT_READ_FAILED": return t("The file could not be read. Check that it still exists and that you are allowed to open it.");
      default: return t("The file is damaged or not complete, so Office can't open it.");
    }
  }
}
