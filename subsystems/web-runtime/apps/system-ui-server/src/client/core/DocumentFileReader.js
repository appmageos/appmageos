const BINARY_STRING_CHUNK = 32 * 1024;
const NATIVE_READ_CHUNK = 256 * 1024;

export function bytesToBase64(bytes, encode = globalThis.btoa) {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += BINARY_STRING_CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + BINARY_STRING_CHUNK));
  }
  return encode(binary);
}

/** `keepBom`: leave a leading byte order mark in the text, so a save can write it back. */
export async function readHttpFile(filePath, encoding, fetchImpl = globalThis.fetch, { keepBom = false } = {}) {
  if (typeof fetchImpl !== "function") return null;
  const response = await fetchImpl(`/api/files/stream?path=${encodeURIComponent(filePath)}`);
  if (!response.ok) throw new Error(`File stream failed (${response.status})`);
  if (encoding === "base64") {
    return bytesToBase64(new Uint8Array(await response.arrayBuffer()));
  }
  if (keepBom) return new TextDecoder("utf-8", { ignoreBOM: true }).decode(await response.arrayBuffer());
  return response.text();
}

export async function readNativeFile(filePath, encoding, nativeFs = globalThis.AppMageFS, { keepBom = false } = {}) {
  if (!nativeFs?.open || !nativeFs?.readRange || !nativeFs?.release) return null;

  let descriptor;
  try {
    descriptor = await nativeFs.open(filePath, { writable: false });
    if (!descriptor?.handle || !Number.isFinite(descriptor?.size)) {
      throw new Error("Native filesystem returned an invalid resource descriptor");
    }

    const chunks = [];
    let total = 0;
    for (let offset = 0; offset < descriptor.size; offset += NATIVE_READ_CHUNK) {
      const result = await nativeFs.readRange(descriptor.handle, offset, Math.min(NATIVE_READ_CHUNK, descriptor.size - offset));
      const bytes = Uint8Array.from(result?.bytes || []);
      if (bytes.length === 0) break;
      chunks.push(bytes);
      total += bytes.length;
    }

    if (encoding !== "base64") {
      const decoder = new TextDecoder("utf-8", { ignoreBOM: keepBom });
      return chunks.map((chunk, index) => decoder.decode(chunk, { stream: index < chunks.length - 1 })).join("");
    }
    const bytes = new Uint8Array(total);
    let cursor = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, cursor);
      cursor += chunk.length;
    }
    return bytesToBase64(bytes);
  } finally {
    if (descriptor?.handle) await nativeFs.release(descriptor.handle).catch(() => {});
  }
}
