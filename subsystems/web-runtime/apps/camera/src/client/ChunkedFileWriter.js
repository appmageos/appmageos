import { contractError } from "@appmage/app-sdk";

/** Canonical base64 of bytes, built in slices so a large piece never overflows the argument list. */
export function base64Bytes(bytes) {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 8192) binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  return btoa(binary);
}

export async function digestBytes(bytes) {
  if (globalThis.crypto?.subtle?.digest) {
    const checksum = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes));
    return `sha256:${Array.from(checksum, value => value.toString(16).padStart(2, "0")).join("")}`;
  }
  const { createHash } = await import("node:crypto");
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

export const PIECE_BYTES = 1024 * 1024;
/** What is queued goes to the disk at least this often, so that a crash costs seconds of a recording. */
export const FLUSH_MS = 2000;
export const MAX_BACKLOG_BYTES = 32 * 1024 * 1024;

/**
 * Writes a file while its content is still being produced, through FileManagerRpc's chunked upload:
 * open, append pieces strictly in order, then finish (published atomically under the final name) or abort (nothing
 * published, the temporary file removed). Only the not-yet-sent tail is held in memory: blobs are queued, joined into
 * pieces of about PIECE_BYTES and sent one at a time. A write that falls further behind than maxBacklogBytes fails
 * rather than growing without bound. The first failure is kept in `error`, reported once through onError, and makes
 * every later push a no-op. finish then publishes what was written before it, with `partial` in the reply; when nothing
 * was, or the file service can't, it throws, and release() leaves the rest to the file service.
 */
export class ChunkedFileWriter {
  constructor({ rpc, filePath, pieceBytes = PIECE_BYTES, maxBacklogBytes = MAX_BACKLOG_BYTES, maxBytes, onError, onProgress, flushMs = FLUSH_MS, transform = null }) {
    this.rpc = rpc;
    this.filePath = filePath;
    this.pieceBytes = pieceBytes;
    this.maxBacklogBytes = maxBacklogBytes;
    this.maxBytes = maxBytes;
    this.flushMs = flushMs;
    this.transform = transform;   // { push(bytes), end() }: changes the content on its way to the disk
    this.flushedAt = Date.now();
    this.onError = onError;
    this.onProgress = onProgress;
    this.uploadId = null;
    this.pieceMaxBytes = pieceBytes;
    this.pending = [];
    this.pendingBytes = 0;
    this.sentBytes = 0;
    this.index = 0;
    this.chain = Promise.resolve();
    this.error = null;
    this.closed = false;
  }

  get log() { return this._log || (this._log = globalThis.window?.Logger ? new globalThis.window.Logger("ChunkedFileWriter") : null); }

  /** Bytes accepted so far (sent and still queued). */
  get totalBytes() { return this.sentBytes + this.pendingBytes; }

  async open({ expectedBytes } = {}) {
    const reply = await this.rpc("FileManagerRpc.beginUpload", { filePath: this.filePath, createOnly: true, keepPartial: true, ...(this.maxBytes ? { maxBytes: this.maxBytes } : {}), ...(expectedBytes ? { expectedBytes } : {}) });
    if (!reply?.uploadId) throw contractError("UPLOAD_UNAVAILABLE", "The file service did not open an upload");
    this.uploadId = reply.uploadId;
    this.pieceMaxBytes = Math.min(this.pieceBytes, Number(reply.chunkMaxBytes) || this.pieceBytes);
    return reply;
  }

  fail(error) {
    if (this.error) return;
    this.error = error;
    this.pending = [];
    this.pendingBytes = 0;
    this.log?.warn?.("Chunked write failed", { code: error?.code, message: error?.message });
    try { this.onError?.(error); } catch { /* the observer cannot change the outcome */ }
  }

  /** Queue produced bytes; a full piece is sent in the background, in order. */
  push(blob) {
    if (this.error || this.closed || !blob?.size) return;
    this.pending.push(blob);
    this.pendingBytes += blob.size;
    if (this.pendingBytes > this.maxBacklogBytes) { this.fail(contractError("WRITE_TOO_SLOW", "The disk could not keep up with the recording")); return; }
    const due = Date.now() - this.flushedAt >= this.flushMs;
    if (!due && this.pendingBytes < this.pieceMaxBytes) return;
    this.flushedAt = Date.now();
    this.schedule(due);
  }

  schedule(all) {
    this.chain = this.chain.then(() => this.send(all)).catch(error => this.fail(error));
    return this.chain;
  }

  /** Send queued bytes: whole pieces only, or everything when `all` (the end of the content). */
  async send(all) {
    while (!this.error && (all ? this.pendingBytes > 0 : this.pendingBytes >= this.pieceMaxBytes)) {
      const blobs = [];
      let size = 0;
      while (this.pending.length && size < this.pieceMaxBytes) { const blob = this.pending.shift(); blobs.push(blob); size += blob.size; }
      this.pendingBytes -= size;
      const bytes = new Uint8Array(await new Blob(blobs).arrayBuffer());
      await this.write(this.transform ? this.transform.push(bytes) : bytes);
    }
  }

  async write(bytes) {
    for (let offset = 0; offset < bytes.length && !this.error; offset += this.pieceMaxBytes) {
      const piece = bytes.subarray(offset, offset + this.pieceMaxBytes);
      await this.rpc("FileManagerRpc.appendUpload", { uploadId: this.uploadId, index: this.index, contentBase64: base64Bytes(piece), chunkSha256: await digestBytes(piece) });
      this.index += 1;
      this.sentBytes += piece.length;
      this.onProgress?.({ sentBytes: this.sentBytes, totalBytes: this.totalBytes });
    }
  }

  /** Send everything still queued, then publish and return the service's reply. FILE_EXISTS leaves the upload open for another name. */
  async finish({ filePath } = {}) {
    this.closed = true;
    await this.schedule(true);
    if (this.transform) await (this.chain = this.chain.then(() => this.write(this.transform.end())).catch(error => this.fail(error)));
    if (this.error && !this.sentBytes) throw this.error;
    const expectedBytes = this.sentBytes;
    const reply = await this.rpc("FileManagerRpc.finishUpload", { uploadId: this.uploadId, ...(filePath && filePath !== this.filePath ? { filePath } : {}), ...(expectedBytes ? { expectedBytes } : {}) });
    if (reply?.success === true) this.uploadId = null;   // published; anything else is the caller's to judge, then abort
    return this.error ? { ...reply, partial: true } : reply;
  }

  /** The window can't finish this file: the file service publishes what it has, now or when it notices the silence. */
  async release() {
    this.closed = true;
    if (!this.error) await this.schedule(true);
    await this.end({ keep: true });
  }

  /** Throw everything away. */
  async abort() { await this.end({}); }

  async end(how) {
    this.closed = true;
    this.error ||= contractError("UPLOAD_ABORTED", "The write was abandoned");
    this.pending = [];
    this.pendingBytes = 0;
    const uploadId = this.uploadId;
    this.uploadId = null;
    if (!uploadId) return;
    await this.chain.catch(() => {});
    try { await this.rpc("FileManagerRpc.abortUpload", { uploadId, ...how }); }
    catch (error) { this.log?.debug?.("Abort not confirmed", { message: error?.message }); }
  }
}
