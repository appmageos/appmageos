// Thin transport: talks to a real running AppMageOS dev instance the exact
// same way every manual Experience investigation in this repo's history
// has (`just run --instance <name> -- "os-cfg rpc call <Method> --params-
// base64 <b64>"` / `just write --instance <name> <remote> <local>`) --
// this file automates that, nothing more. It is intentionally the ONLY
// place that knows about `just`/`os-cfg`/base64 wire mechanics; everything
// above it (ExperienceRuntimeClient) only ever calls plain method names.
import { execFile } from "node:child_process";
import { writeFile as fsWriteFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export class JustInstanceTransport {
  // `uid`: the session user os-cfg should target (its own default is 1000). A VM booted from the
  // installer image runs its live desktop as a different user (e.g. 953), so this stays explicit.
  constructor({ instance, repoRoot, timeoutMs = 30000, uid = process.env.APPMAGE_UID || null }) {
    if (!instance) throw new TypeError("JustInstanceTransport requires an instance name");
    this.instance = instance;
    this.uid = uid;
    this.repoRoot = repoRoot || process.cwd();
    this.timeoutMs = timeoutMs;
  }

  /** Runs an arbitrary shell command on the instance, returns trimmed stdout. Throws on nonzero exit. */
  async run(command) {
    const { stdout } = await execFileAsync("just", ["run", "--instance", this.instance, "--", command], {
      cwd: this.repoRoot, timeout: this.timeoutMs, maxBuffer: 32 * 1024 * 1024,
    });
    return stdout.trim();
  }

  /** Copies local file content to an absolute path on the instance. */
  async writeFile(remotePath, content) {
    const dir = await mkdtemp(path.join(tmpdir(), "appmage-experience-transport-"));
    const localPath = path.join(dir, "payload");
    try {
      await fsWriteFile(localPath, content, "utf8");
      await execFileAsync("just", ["write", "--instance", this.instance, remotePath, localPath], {
        cwd: this.repoRoot, timeout: this.timeoutMs,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  /** Calls an RPC method (e.g. "ExperienceRuntimeRpc.createSession") with a plain-object params payload, returns the parsed envelope's `data` -- throws an Error (with `.code`) on `ok:false`. */
  async call(method, params = {}) {
    const b64 = Buffer.from(JSON.stringify(params)).toString("base64url");
    const stdout = await this.run(`os-cfg rpc call ${method} --params-base64 ${b64}${this.uid ? ` --uid ${this.uid}` : ""}`);
    let envelope;
    try {
      envelope = JSON.parse(stdout);
    } catch (err) {
      throw new Error(`Non-JSON RPC response from ${method}: ${stdout.slice(0, 500)}`);
    }
    if (!envelope.ok) {
      const err = new Error(envelope.error?.message || `${method} failed`);
      err.code = envelope.error?.code || "UNKNOWN_ERROR";
      throw err;
    }
    return envelope.data;
  }
}
