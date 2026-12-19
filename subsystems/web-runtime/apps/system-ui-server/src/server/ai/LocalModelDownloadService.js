// subsystems/web-runtime/apps/system-ui-server/src/server/ai/LocalModelDownloadService.js
//
// Phase 1 (local-ai-engine-architecture.md §5): routes model file downloads through the real
// org.appmage.Root1 DownloadManager -- NOT a bespoke downloader. One DownloadManager
// job per file (llm/embed = 1 file, stt/tts = a file set), destinationClass "ai-model-artifact",
// verified and moved into the shared read-only /var/lib/appmage/ai-models/ tree on success.
//
// The `root1Client` dependency is injected so this is testable without a live D-Bus daemon.
// `createDefaultRoot1Client()` is the real production wiring, used at construction time only --
// split across TWO transports, a real distinction discovered live (2026-09-13, test machine
// instance), not a design choice made up front:
//   - create(): DownloadManager.create() requires `session_agent=True` (download_manager.py) --
//     only the trusted `appmage-session-agent` binary's own D-Bus identity passes that check
//     (verified by executable path + cgroup, appmage-dbus-server.py's require_session_agent()).
//     Routed through the session-agent's Unix socket (same protocol as Root1ClientService.js),
//     which the agent's own allowlisted `call_root()` forwards to DownloadCreate as itself.
//   - get()/cancel(): DownloadGet has NO session_agent requirement at all (an ownership-uid
//     check only) -- direct dbus-next D-Bus calls work fine, no session-agent hop needed. cancel()
//     DOES require session_agent, so it's routed the same way as create().

import path from "node:path";
import net from "node:net";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { BaseClass } from "../../../../user-session-server/src/runtime-kit/index.js";
import { runDownloadJob } from "../helpers/download-job.js";

const execFileAsync = promisify(execFile);

const AI_MODELS_ROOT = "/var/lib/appmage/ai-models";
const DEFAULT_POLL_INTERVAL_MS = 1000;

/** Session-agent socket call, matching Root1ClientService.js's exact wire protocol
 * (`{kind:"run", args}` newline-terminated JSON in, `{ok, result|error}` JSON out). Not reusing
 * Root1ClientService directly since it's a BaseService tied to appServer DI; this is the same
 * protocol as a plain function, usable from a plain class like this one. */
function callSessionAgent(args, { timeout = 180_000 } = {}) {
  const socketPath = process.env.APPMAGE_SESSION_AGENT_SOCKET
    || `${process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 0}`}/appmage/session-agent.sock`;
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let response = "";
    const timer = setTimeout(() => socket.destroy(new Error("session agent timed out")), timeout);
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(`${JSON.stringify({ kind: "run", args })}\n`));
    socket.on("data", (chunk) => { response += chunk; });
    socket.on("end", () => {
      clearTimeout(timer);
      try {
        const envelope = JSON.parse(response.trim());
        if (!envelope.ok) throw new Error(envelope.error || "session agent rejected operation");
        resolve(JSON.parse(envelope.result));
      } catch (error) {
        reject(error);
      }
    });
    socket.on("error", (error) => { clearTimeout(timer); reject(error); });
  });
}

/** Real production D-Bus client for the direct (non-session-agent) calls. */
export async function createDefaultRoot1Client() {
  const { root1Interface } = await import("../helpers/system-bus.js");
  return {
    async create(spec) {
      return callSessionAgent(["download-create", JSON.stringify(spec)]);
    },
    async get(jobId) {
      return JSON.parse(await (await root1Interface()).DownloadGet(jobId));
    },
    async cancel(jobId) {
      return callSessionAgent(["download-cancel", jobId]);
    },
  };
}

/**
 * Resolves the source URL(s) DownloadManager should fetch from for one catalog file reference.
 *
 * §5.2 (proposed as a general standard, not AI-specific): production should proxy through an
 * osPortal resolve endpoint (302-redirect-or-cache, osPortal's choice) rather than the client
 * hitting HuggingFace directly. That resolve endpoint doesn't exist yet anywhere in the codebase
 * (§13 item 5 -- needs a cross-team design conversation). This function is the single seam to
 * change once it does: swap the returned URL for the osPortal-proxied one, and every caller of
 * this function picks it up with zero other changes.
 */
export function resolveDownloadSource({ hfRepo, hfFile, downloadUrl }) {
  // TODO(§5.2, §13 item 5): replace with the osPortal resolve-endpoint URL once that contract
  // exists. Direct-to-HuggingFace is a deliberate, temporary placeholder, not the final design.
  // `downloadUrl` is an escape hatch for catalog entries whose real artifact doesn't live on
  // HuggingFace at all -- e.g. piper-en-single's .tar.bz2 bundle (model + tokens + espeak-ng-data
  // together) is only published as a GitHub release asset (k2-fsa/sherpa-onnx, tag "tts-models");
  // the HF repo of the same name only carries the loose, unbundled files. Caught live testing
  // 2026-09-13: the HF-derived URL 404s outright for that entry.
  if (downloadUrl) return [downloadUrl];
  return [`https://huggingface.co/${hfRepo}/resolve/main/${hfFile}`];
}

function finalPathFor(entry, fileName) {
  return path.join(AI_MODELS_ROOT, entry.kind, entry.id, fileName);
}

export class LocalModelDownloadService extends BaseClass {
  constructor(appServer, { root1Client = null, fs: fsOverride = null, pollIntervalMs = DEFAULT_POLL_INTERVAL_MS, extractArchive = null, connectivity = null, stallMs, confirmDelaysMs } = {}) {
    super(appServer);
    this._root1Client = root1Client;
    // PlatformCapabilityService (the one connectivity signal); injectable for tests.
    this._connectivity = connectivity;
    this._active = new Map(); // entry id -> AbortController of its running download
    this._jobOptions = { ...(stallMs ? { stallMs } : {}), ...(confirmDelaysMs ? { confirmDelaysMs } : {}) };
    this.fs = fsOverride || null; // lazily import node:fs/promises in production if not injected
    this._pollIntervalMs = pollIntervalMs;
    // Injectable so tests can assert extraction happened without shelling out to real `tar`.
    this._extractArchive = extractArchive || (async (archivePath, destDir) => {
      await execFileAsync("tar", ["xjf", archivePath, "-C", destDir]);
    });
  }

  async _root1() {
    if (!this._root1Client) this._root1Client = await createDefaultRoot1Client();
    return this._root1Client;
  }

  async _connectivitySource() {
    if (this._connectivity) return this._connectivity;
    try {
      return (await this.appServer?.getService?.("PlatformCapabilityService")) || null;
    } catch {
      return null;
    }
  }

  async _fs() {
    if (!this.fs) this.fs = await import("node:fs/promises");
    return this.fs;
  }

  /** Every file a catalog entry's chosen variant needs, as { fileName, hfRepo, hfFile } tuples --
   * llm/embed variants carry a single hfFile; stt/tts variants carry hfFiles (a file set sharing
   * one hfRepo, per §4's catalog schema). Pure function, exported for tests. */
  static filesForVariant(variant) {
    if (Array.isArray(variant.hfFiles)) {
      return variant.hfFiles.map((hfFile) => ({ fileName: hfFile, hfRepo: variant.hfRepo, hfFile }));
    }
    if (variant.hfFile) {
      return [{ fileName: variant.hfFile, hfRepo: variant.hfRepo, hfFile: variant.hfFile, downloadUrl: variant.downloadUrl }];
    }
    return [];
  }

  /**
   * Downloads every file a catalog entry's variant needs, verifies+moves each into the shared
   * final location, and reports progress via `onProgress({ fileName, fileIndex, totalFiles,
   * percent, phase })` for streaming callers per §10.2's transparent-download-status contract.
   * `phase` is "downloading" or "waiting-for-network": while the internet is down or
   * behind a sign-in page the transfer pauses and resumes by itself when it is back. Resolves
   * once every file has landed at its final path; throws a DownloadFailedError (`code`, plain
   * message) on a real failure, or with code "cancelled" when `signal` aborts (Settings' Cancel:
   * it cancels the running job and any wait), partial-file cleanup left to the caller's registry
   * reconciliation (§5 point 4).
   */
  async downloadEntry(entry, variant, { onProgress = () => {}, signal: outer = null } = {}) {
    const files = LocalModelDownloadService.filesForVariant(variant);
    if (files.length === 0) throw new Error(`Catalog entry '${entry.id}' variant has no downloadable files`);
    const controller = new AbortController();
    if (outer?.aborted) controller.abort();
    outer?.addEventListener?.("abort", () => controller.abort(), { once: true });
    this._active.set(entry.id, controller);
    try {
      await this._downloadFiles(entry, variant, files, onProgress, controller.signal);
    } finally {
      if (this._active.get(entry.id) === controller) this._active.delete(entry.id);
    }
  }

  /** Settings' Cancel: stops the entry's running download (its job and any wait for the network).
   *  The download then rejects with code "cancelled". False when nothing is running. */
  cancelEntry(entryId) {
    const controller = this._active.get(entryId);
    if (!controller) return false;
    controller.abort();
    return true;
  }

  async _downloadFiles(entry, variant, files, onProgress, signal) {

    const root1 = await this._root1();
    const fs = await this._fs();
    const connectivity = await this._connectivitySource();
    await fs.mkdir(path.join(AI_MODELS_ROOT, entry.kind, entry.id), { recursive: true });

    for (let fileIndex = 0; fileIndex < files.length; fileIndex++) {
      const file = files[fileIndex];
      const sources = resolveDownloadSource(file);
      // The same artifact path every time: a job started again after the network came back
      // resumes the worker's .part instead of starting over.
      await runDownloadJob({
        root1,
        connectivity,
        log: this.log,
        signal,
        pollIntervalMs: this._pollIntervalMs,
        ...this._jobOptions,
        spec: {
          provider: "http",
          destinationClass: "ai-model-artifact",
          artifact: `${entry.id}/${file.fileName}`,
          sources,
          title: `${entry.id} (${file.fileName})`,
          ...(variant.expectedSha256 ? { expectedSha256: variant.expectedSha256 } : {}),
        },
        onUpdate: ({ phase, percent }) => onProgress({
          fileName: file.fileName,
          fileIndex,
          totalFiles: files.length,
          percent,
          phase,
        }),
      });

      // Move from the DownloadManager cache destination into the shared, final location.
      // finalRecord doesn't carry the cache path directly in the public job shape (§5's
      // `_public()` strips it) -- destinationPath is metadata-only server-side, so this service
      // reconstructs the expected cache path from the same convention `download_manager.py`
      // uses (CACHE_ROOT/"ai-models"/<artifact>) rather than trusting an untrusted echo.
      const cachePath = `/var/cache/appmage/downloads/ai-models/${entry.id}/${file.fileName}`;
      const finalPath = finalPathFor(entry, file.fileName);
      await this._moveFile(fs, cachePath, finalPath);

      // §4's TTS entries (e.g. piper) ship as one .tar.bz2 bundling the onnx model + tokens +
      // an espeak-ng-data/ directory -- HF's /resolve/main/ can only serve single files, so the
      // archive itself is the "file", extracted here into the same per-entry directory the
      // orchestrator's _execCommandFor already expects individual files to live in.
      if (variant.archive) {
        await this._extractArchive(finalPath, path.join(AI_MODELS_ROOT, entry.kind, entry.id));
      }
    }
  }

  /** fs.rename() only works within a single filesystem -- caught live (2026-09-13): on a real
   * machine, /var/cache (the DownloadManager's cache destination) and /var/lib (where finished
   * artifacts actually live) are separate mounts, so every single real download through this
   * service failed with `EXDEV: cross-device link not permitted` on this exact line, silently
   * leaving the finished file stuck in cache forever. rename() is still tried first (the common
   * same-filesystem case, and atomic when it applies); EXDEV falls back to copy+unlink, which
   * isn't atomic but is the only option across a mount boundary.
   *
   * The cleanup unlink() is best-effort, not part of the contract -- caught live (2026-09-13):
   * the cache file is root-owned (the download-worker runs as root), and while
   * _relax_cache_permissions (appmage-download-worker) makes the FILE and its containing
   * directories readable/traversable (0644/0755) so copyFile() here can read it, deleting a
   * directory entry needs WRITE on the *directory*, which 0755 deliberately does not grant to
   * non-owners. copyFile() already succeeding means the actual goal -- the model usable at
   * `dest` -- is achieved; failing the whole download over an orphaned cache copy the download
   * worker itself should be the one to clean up would be strictly worse than a few stray MB in
   * /var/cache. */
  /** Removes every downloaded file for a catalog entry -- the Settings -> AI Models panel's
   * Delete action (local-ai-engine-architecture.md §7.1). Just the entry's whole per-model
   * directory, recursively -- simpler and more robust than tracking individual file names
   * (which can include an extracted archive's directory, e.g. piper's espeak-ng-data/), and
   * matches how LocalModelRegistry.reconcile() already checks presence (per-entry directory
   * under AI_MODELS_ROOT/<kind>/<id>/). Idempotent: deleting an already-absent entry is a
   * no-op, not an error (force: true), so a caller never needs to check existence first. */
  async deleteEntry(entry) {
    const fs = await this._fs();
    await fs.rm(path.join(AI_MODELS_ROOT, entry.kind, entry.id), { recursive: true, force: true });
  }

  async _moveFile(fs, src, dest) {
    try {
      await fs.rename(src, dest);
    } catch (error) {
      if (error.code !== "EXDEV") throw error;
      await fs.copyFile(src, dest);
      await fs.unlink(src).catch((unlinkError) => {
        this.log?.warn?.("LocalModelDownloadService: couldn't remove cache copy after cross-device move (non-fatal)", { src, error: unlinkError.message });
      });
    }
  }
}
