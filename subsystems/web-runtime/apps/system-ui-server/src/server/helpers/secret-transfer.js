// Secret Service transfer encoding (keyring spec §7.2,
// project/docs/architecture/design/subsystems/web-runtime/apps/keyring-ui-app.md).
// Pure functions: the D-Bus daemon keeps each session's algorithm and key and
// passes them with every call, so a session server restart never breaks a
// client's open session. Nothing here logs.
import crypto from "node:crypto";

export const PLAIN = "plain";
export const DH_AES = "dh-ietf1024-sha256-aes128-cbc-pkcs7";
export const SUPPORTED_ALGORITHMS = Object.freeze([PLAIN, DH_AES]);

// RFC 2409 Second Oakley Group (1024-bit MODP), generator 2.
const MODP2_PRIME = Buffer.from(
  "FFFFFFFFFFFFFFFFC90FDAA22168C234C4C6628B80DC1CD129024E088A67CC74020BBEA63B139B22514A08798E3404DDEF9519B3CD3A431B302B0A6DF25F14374FE1356D6D51C245E485B576625E7EC6F44C42E9A637ED6B0BFF5CB6F406B7EDEE386BFB5A899FA5AE9F24117C4B1FE649286651ECE65381FFFFFFFFFFFFFFFF",
  "hex"
);
const PRIME_BYTES = MODP2_PRIME.length;
const PRIME_BIGINT = BigInt(`0x${MODP2_PRIME.toString("hex")}`);

export class SecretTransferError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code; // "NotSupported" | "InvalidArgs"
  }
}

function leftPad(buffer, length) {
  if (buffer.length >= length) return buffer;
  return Buffer.concat([Buffer.alloc(length - buffer.length), buffer]);
}

/**
 * Open a transfer session. Returns { output, key } (Buffers; key empty for plain).
 * @param {string} algorithm
 * @param {Buffer} input the client's public key for DH, empty for plain
 */
export function openTransferSession(algorithm, input = Buffer.alloc(0)) {
  if (algorithm === PLAIN) return { output: Buffer.alloc(0), key: Buffer.alloc(0) };
  if (algorithm !== DH_AES) throw new SecretTransferError("NotSupported", `Algorithm ${String(algorithm).slice(0, 64)} is not supported`);
  const clientPublic = Buffer.from(input);
  if (!clientPublic.length || clientPublic.length > PRIME_BYTES + 1) throw new SecretTransferError("InvalidArgs", "Invalid public key");
  const value = BigInt(`0x${clientPublic.toString("hex")}`);
  if (value < 2n || value > PRIME_BIGINT - 2n) throw new SecretTransferError("InvalidArgs", "Invalid public key");
  const dh = crypto.createDiffieHellman(MODP2_PRIME, Buffer.from([2]));
  dh.generateKeys();
  const shared = leftPad(dh.computeSecret(clientPublic), PRIME_BYTES);
  const key = Buffer.from(crypto.hkdfSync("sha256", shared, Buffer.alloc(0), Buffer.alloc(0), 16));
  shared.fill(0);
  return { output: dh.getPublicKey(), key };
}

function aesKey(key) {
  const buffer = Buffer.from(key || []);
  if (buffer.length !== 16) throw new SecretTransferError("InvalidArgs", "Session has no transfer key");
  return buffer;
}

/** Decode a client-sent secret into UTF-8 text. */
export function decodeSecret({ algorithm, key, parameters, value }) {
  let bytes;
  if (algorithm === PLAIN) {
    bytes = Buffer.from(value || []);
  } else if (algorithm === DH_AES) {
    const iv = Buffer.from(parameters || []);
    if (iv.length !== 16) throw new SecretTransferError("InvalidArgs", "Invalid secret parameters");
    try {
      const decipher = crypto.createDecipheriv("aes-128-cbc", aesKey(key), iv);
      bytes = Buffer.concat([decipher.update(Buffer.from(value || [])), decipher.final()]);
    } catch (error) {
      if (error instanceof SecretTransferError) throw error;
      throw new SecretTransferError("InvalidArgs", "Secret could not be decrypted");
    }
  } else {
    throw new SecretTransferError("NotSupported", "Unknown session algorithm");
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new SecretTransferError("InvalidArgs", "Secret values must be UTF-8 text");
  } finally {
    bytes.fill(0);
  }
}

/** Encode stored text for a session. Returns { parameters, value } Buffers. */
export function encodeSecret({ algorithm, key, text }) {
  const plain = Buffer.from(String(text ?? ""), "utf8");
  if (algorithm === PLAIN) return { parameters: Buffer.alloc(0), value: plain };
  if (algorithm !== DH_AES) throw new SecretTransferError("NotSupported", "Unknown session algorithm");
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv("aes-128-cbc", aesKey(key), iv);
  const value = Buffer.concat([cipher.update(plain), cipher.final()]);
  plain.fill(0);
  return { parameters: iv, value };
}
