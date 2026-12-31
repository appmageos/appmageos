import { contractError } from "@appmage/app-sdk";

const PIECE_BYTES = 1024 * 1024;

function base64(bytes) {
  let binary = "";
  for (let at = 0; at < bytes.length; at += 8192) binary += String.fromCharCode(...bytes.subarray(at, at + 8192));
  return btoa(binary);
}

async function digest(bytes) {
  const sum = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes));
  return `sha256:${Array.from(sum, b => b.toString(16).padStart(2, "0")).join("")}`;
}

/** Stores one file of the draft, piece by piece (one RPC message can't hold a large file). Returns the draft's entry for it. */
export async function uploadAttachment(rpc, file) {
  const about = { filename: file.name || "attachment", contentType: file.type || "application/octet-stream", sizeBytes: file.size };
  const upload = await rpc("MailRpc.beginAttachment", { sizeBytes: file.size, filename: about.filename });
  if (!upload?.id) throw contractError("UPLOAD_UNAVAILABLE", "Mail did not accept the file");
  if (upload.complete) return { id: upload.id, ...about };
  const size = Math.min(PIECE_BYTES, Number(upload.chunkMaxBytes) || PIECE_BYTES);
  for (let index = 0, at = 0; at < file.size; index += 1, at += size) {
    const piece = new Uint8Array(await file.slice(at, at + size).arrayBuffer());
    await rpc("MailRpc.appendAttachment", { uploadId: upload.uploadId, index, contentBase64: base64(piece), chunkSha256: await digest(piece) });
  }
  const done = await rpc("MailRpc.finishAttachment", { uploadId: upload.uploadId, sizeBytes: file.size });
  return { ...about, id: done.id, sizeBytes: done.sizeBytes };
}

/** Asks again while a file is still on its way from the mail server ({ pending: true }), for up to `forMs`. */
export async function whenHere(ask, { forMs = 10 * 60_000, everyMs = 500 } = {}) {
  for (const until = Date.now() + forMs; ;) {
    const answer = await ask();
    if (!answer?.pending) return answer;
    if (Date.now() > until) throw contractError("ATTACHMENT_TOO_SLOW", "The file did not arrive in time");
    await new Promise(resolve => setTimeout(resolve, everyMs));
  }
}

/** A file of a mail as a Blob, read in pieces. */
export async function readAttachment(rpc, { messageId, index, contentType }) {
  const pieces = [];
  for (let offset = 0, size = 1; offset < size;) {
    const piece = await whenHere(() => rpc("MailRpc.readAttachment", { messageId, index, offset }));
    const bytes = Uint8Array.from(atob(piece.contentBase64), c => c.charCodeAt(0));
    size = piece.sizeBytes;
    if (!bytes.length) break;
    pieces.push(bytes);
    offset += bytes.length;
  }
  return new Blob(pieces, { type: contentType });
}
