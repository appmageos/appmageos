import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { Logger, writeAtomic, childEnvironment, childInput } from "../../../../user-session-server/src/runtime-kit/index.js";

const defaultLog = Logger.getLogger("os-core", "SealedKeyFile");
const CREDENTIAL_NAME = "appmage-keyring";
const HEX_KEY = /^[0-9a-f]{64}$/;

// systemd-creds messages that mean the credential was sealed for another
// machine, user or installation (creds-util.c), as opposed to a service that
// is not reachable yet or a timeout.
const SEALED_ELSEWHERE = /incorrect key|Bad message|different machine|another system|does not belong to this TPM|policy does not match|does not match (?:filename|expected name)|scoped to/i;
const RETRY_DELAYS_MS = [500, 1500, 4000];

function runCreds(args, input) {
  return new Promise((resolve, reject) => {
    let notTaken = null;
    const child = execFile("systemd-creds", args, { env: childEnvironment(), timeout: 15_000, maxBuffer: 64 * 1024, encoding: "buffer" },
      (error, stdout, stderr) => {
        // Ended well without taking what it was given: its answer isn't about our input.
        if (!error && notTaken) error = Object.assign(new Error("systemd-creds ended before it had read its input"), { code: notTaken.code });
        if (!error) return resolve(stdout);
        error.stderrText = Buffer.isBuffer(stderr) ? stderr.toString("utf8") : String(stderr || "");
        reject(error);
      });
    childInput(child, (error) => { notTaken = error; }).end(input ?? "");
  });
}

/** The key cannot be opened here: sealed on another computer or installation. */
export class SealedElsewhereError extends Error {
  constructor(message) { super(message); this.code = "SEALED_ELSEWHERE"; }
}

/** The credential service did not answer (not started yet, timeout); try again later. */
export class CredentialsUnavailableError extends Error {
  constructor(message) { super(message); this.code = "CREDENTIALS_UNAVAILABLE"; }
}

/**
 * A keyring key kept next to its database only in sealed form.
 *
 * The key used to be stored as plaintext hex beside default.db, so anyone who
 * copied the folder (a backup, home sync, a disk image) held both the
 * database and its key. The key is now sealed with
 * `systemd-creds encrypt --user`: bound to this machine's credential key
 * (and TPM2 when present), its machine ID, and the account's UID and name.
 * Only the same user on the same machine can open it, through systemd's
 * credential service, without root.
 *
 * The plaintext file is migrated on first read and then removed. When
 * sealing is unavailable (no persistent host key and no TPM2, e.g. the live
 * image), the plaintext key is kept so the keyring keeps working.
 */
export class SealedKeyFile {
  constructor(keyPath, { run = runCreds, log = defaultLog, delays = RETRY_DELAYS_MS } = {}) {
    this.keyPath = keyPath;
    this.sealedPath = `${keyPath}.cred`;
    this.run = run;
    this.log = log;
    this.delays = delays;
  }

  async #decrypt(sealed) {
    let last;
    for (let attempt = 0; attempt <= this.delays.length; attempt++) {
      try {
        return await this.run(["decrypt", "--user", `--name=${CREDENTIAL_NAME}`, "-", "-"], sealed);
      } catch (error) {
        const text = `${error.stderrText || ""} ${error.message || ""}`;
        if (SEALED_ELSEWHERE.test(text)) throw new SealedElsewhereError("Keyring key was sealed elsewhere");
        last = error;
        if (attempt < this.delays.length) await new Promise(done => setTimeout(done, this.delays[attempt]));
      }
    }
    throw new CredentialsUnavailableError(`Credential service unavailable: ${last?.message || "unknown"}`);
  }

  async exists() {
    for (const file of [this.sealedPath, this.keyPath]) {
      try { await fs.access(file); return true; } catch {}
    }
    return false;
  }

  async #readPlain() {
    try {
      return (await fs.readFile(this.keyPath, "utf8")).trim();
    } catch (err) {
      if (err.code === "ENOENT") return null;
      throw err;
    }
  }

  async #unseal() {
    let sealed;
    try {
      sealed = await fs.readFile(this.sealedPath);
    } catch (err) {
      if (err.code === "ENOENT") return null;
      throw err;
    }
    const hex = (await this.#decrypt(sealed)).toString("utf8").trim();
    if (!HEX_KEY.test(hex)) throw new SealedElsewhereError("Sealed keyring key is malformed");
    return hex;
  }

  /** Seal hex and only then remove any plaintext copy. Returns false if sealing is unavailable. */
  async write(hex) {
    if (!HEX_KEY.test(hex)) throw new Error("Keyring key must be 32 bytes of hex");
    let sealed;
    try {
      sealed = await this.run(["encrypt", "--user", `--name=${CREDENTIAL_NAME}`, "-", "-"], Buffer.from(hex));
    } catch (err) {
      this.log.warn("Keyring key could not be sealed; keeping it in a private file", { error: err.message });
      await writeAtomic(this.keyPath, hex, { mode: 0o600 });
      return false;
    }
    await writeAtomic(this.sealedPath, sealed, { mode: 0o600 });
    // Prove the sealed copy opens before the plaintext copy goes away.
    if (await this.#unseal() !== hex) throw new Error("Sealed keyring key did not verify");
    await fs.rm(this.keyPath, { force: true });
    return true;
  }

  /** The key as hex, or null when none exists. Migrates a plaintext key. */
  async read() {
    const sealed = await this.#unseal();
    const plain = await this.#readPlain();
    if (sealed) {
      if (plain !== null) {
        // A crash between sealing and removal. Remove only an identical copy.
        if (plain === sealed) await fs.rm(this.keyPath, { force: true });
        else this.log.error("Keyring has both a sealed and a different plaintext key; plaintext left in place");
      }
      return sealed;
    }
    if (plain === null) return null;
    if (await this.write(plain)) this.log.info("Sealed the keyring key that was stored as plain text");
    return plain;
  }
}
