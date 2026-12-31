// The malware signature databases ClamAV really has loaded: read from each database's own header
// instead of a fixed number. A .cvd/.cld file starts with a 512-byte ASCII header
// "ClamAV-VDB:<build time>:<version>:<signatures>:<functionality level>:...".
import fs from "fs";
import path from "path";

const HEADER_BYTES = 512;

/** Parses one database header; null when the bytes are not a ClamAV database header. */
export function parseDatabaseHeader(text) {
  const fields = String(text ?? "").replace(/\0+$/u, "").trim().split(":");
  if (fields[0] !== "ClamAV-VDB" || fields.length < 5) return null;
  const version = Number.parseInt(fields[2], 10);
  const signatures = Number.parseInt(fields[3], 10);
  if (!Number.isFinite(version) || !Number.isFinite(signatures) || signatures < 0) return null;
  return { built: fields[1], version, signatures };
}

/** The build time in a header ("08 Dec 2026 06-27 +0000") in milliseconds, or null. */
export function databaseBuildTime(built) {
  const time = Date.parse(String(built ?? "").replace(/(\d\d)-(\d\d)(?= [+-]\d{4}$)/u, "$1:$2"));
  return Number.isFinite(time) ? time : null;
}

/** New signatures come out every day; ClamAV itself warns after seven days. No date counts as old. */
export const signaturesOutdated = (lastUpdated, now = Date.now()) => !(now - lastUpdated <= 7 * 24 * 60 * 60 * 1000) || !lastUpdated;

/**
 * Reads every *.cvd / *.cld in `dir`. Returns the summed signature count (null when no database could be
 * read), when the daily signatures were made (a copy of the image's own set is not new), and a version label such as "daily 28205".
 */
export async function readSignatureDatabases(dir = "/var/lib/clamav") {
  const names = await fs.promises.readdir(dir).catch(() => []);
  let signatureCount = null;
  let dbVersion = null;
  const databases = [];
  for (const name of names.filter(n => /\.(cvd|cld)$/u.test(n)).sort()) {
    const file = path.join(dir, name);
    const stat = await fs.promises.stat(file).catch(() => null);
    if (!stat?.isFile()) continue;
    let header = null;
    const handle = await fs.promises.open(file, "r").catch(() => null);
    if (handle) {
      try {
        const buffer = Buffer.alloc(HEADER_BYTES);
        const { bytesRead } = await handle.read(buffer, 0, HEADER_BYTES, 0);
        header = parseDatabaseHeader(buffer.subarray(0, bytesRead).toString("latin1"));
      } finally {
        await handle.close().catch(() => {});
      }
    }
    if (!header) continue;
    const base = name.replace(/\.(cvd|cld)$/u, "");
    databases.push({ name: base, version: header.version, signatures: header.signatures, builtAt: databaseBuildTime(header.built) });
    signatureCount = (signatureCount ?? 0) + header.signatures;
  }
  const daily = databases.find(d => d.name === "daily") ?? databases[0];
  if (daily) dbVersion = `${daily.name} ${daily.version}`;
  return { signatureCount, lastUpdated: daily?.builtAt ?? null, dbVersion, databases };
}
