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

import { agentAnswer } from "../helpers/root-refusal.js";
import path from "node:path";
import net from "node:net";
import { BaseClass } from "../../../../user-session-server/src/runtime-kit/index.js";
import { DownloadFailedError, failureCode, pollUntilTerminal, runDownloadJob } from "../helpers/download-job.js";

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
        resolve(agentAnswer(response));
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
    // The stores every account uses: only root writes them, and only what is proven (shared_store.py).
    async addSharedAsset(sha256, path) {
      return callSessionAgent(["shared-asset-add", JSON.stringify({ sha256, path })], { timeout: 600_000 });
    },
    async addSharedModel(name, path) {
      return callSessionAgent(["shared-model-add", JSON.stringify({ name, path })]);
    },
    async removeSharedModel(model) {
      return callSessionAgent(["shared-model-remove", model]);
    },
    async getJob(jobId) {
      return JSON.parse(await (await root1Interface()).JobGet(jobId));
    },
    async cancelJob(jobId) {
      return callSessionAgent(["job-cancel", jobId]);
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
export function resolveDownloadSource({ hfRepo, hfFile, hfRevision = "main", downloadUrl }) {
  // TODO(§5.2, §13 item 5): replace with the osPortal resolve-endpoint URL once that contract
  // exists. Direct-to-HuggingFace is a deliberate, temporary placeholder, not the final design.
  // `downloadUrl` is an escape hatch for catalog entries whose real artifact doesn't live on
  // HuggingFace at all -- e.g. a piper voice's .tar.bz2 bundle (model + tokens + espeak-ng-data
  // together) is only published as a GitHub release asset (k2-fsa/sherpa-onnx, tag "tts-models");
  // the HF repo of the same name only carries the loose, unbundled files. Caught live testing
  // 2026-09-13: the HF-derived URL 404s outright for that entry.
  if (downloadUrl) return [downloadUrl];
  return [`https://huggingface.co/${hfRepo}/resolve/${hfRevision}/${hfFile}`];
}

export class LocalModelDownloadService extends BaseClass {
  constructor(appServer, { root1Client = null, pollIntervalMs = DEFAULT_POLL_INTERVAL_MS, connectivity = null, stallMs, confirmDelaysMs } = {}) {
    super(appServer);
    this._root1Client = root1Client;
    // PlatformCapabilityService (the one connectivity signal); injectable for tests.
    this._connectivity = connectivity;
    this._active = new Map(); // entry id -> AbortController of its running download
    this._jobOptions = { ...(stallMs ? { stallMs } : {}), ...(confirmDelaysMs ? { confirmDelaysMs } : {}) };
    this._pollIntervalMs = pollIntervalMs;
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

  /** Every file a catalog entry's chosen variant needs, as { fileName, hfRepo, hfFile } tuples --
   * llm/embed variants carry a single hfFile; stt/tts variants carry hfFiles (a file set sharing
   * one hfRepo, per §4's catalog schema). Pure function, exported for tests. */
  static filesForVariant(variant) {
    const proven = (name) => ({
      ...(variant.hfRevision ? { hfRevision: variant.hfRevision } : {}),
      ...(variant.downloadBase ? { downloadUrl: variant.downloadBase + name } : {}),
      ...(variant.fileBytes ? { bytes: variant.fileBytes[name] } : {}),
      ...(variant.sha256?.[name] ? { sha256: variant.sha256[name] } : {}),
    });
    if (Array.isArray(variant.hfFiles)) {
      return variant.hfFiles.map((hfFile) => ({ fileName: hfFile, hfRepo: variant.hfRepo, hfFile, ...proven(hfFile) }));
    }
    if (variant.hfFile) {
      return [{ fileName: variant.hfFile, hfRepo: variant.hfRepo, hfFile: variant.hfFile, downloadUrl: variant.downloadUrl, ...proven(variant.hfFile) }];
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
    if (entry.retired) throw new DownloadFailedError("not-found", `${entry.id} is no longer offered`);
    if (files.length === 0) throw new Error(`Catalog entry '${entry.id}' variant has no downloadable files`);
    // Everyone on the computer uses the model: a file nobody can check is never installed.
    if (!files.every((file) => /^[0-9a-f]{64}$/u.test(file.sha256 || ""))) throw new DownloadFailedError("not-found", `${entry.id}: a file without a known hash`);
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
    const connectivity = await this._connectivitySource();

    for (let fileIndex = 0; fileIndex < files.length; fileIndex++) {
      const file = files[fileIndex];
      const sources = resolveDownloadSource(file);
      // The same artifact path every time: a job started again after the network came back
      // resumes the worker's .part instead of starting over.
      const done = await runDownloadJob({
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
          expectedSha256: file.sha256,
          ...(file.bytes ? { expectedBytes: file.bytes } : {}),
        },
        onUpdate: ({ phase, percent }) => onProgress({
          fileName: file.fileName,
          fileIndex,
          totalFiles: files.length,
          percent,
          phase,
        }),
      });

      // From the DownloadManager's cache to the models every account uses: root copies the file there when its
      // hash is the catalogue's, and unpacks an archive (piper: model, tokens and an espeak-ng-data/ folder).
      // Root1 says where the download is: a folder of this account's own. (0.3.0's Root1 named no path; this runtime can be newer than it.)
      const cachePath = done?.path || `/var/cache/appmage/downloads/ai-models/${entry.id}/${file.fileName}`;
      await this._install(root1, `${entry.kind}/${entry.id}/${file.fileName}`, cachePath, signal);
    }
  }

  async _install(root1, name, cachePath, signal) {
    const started = await root1.addSharedModel(name, cachePath);
    const record = await pollUntilTerminal({ root1: { get: (id) => root1.getJob(id), cancel: (id) => root1.cancelJob(id) },
      jobId: started.jobId, pollIntervalMs: this._pollIntervalMs, log: this.log, signal });
    if (record.state !== "succeeded") throw new DownloadFailedError(failureCode(record), record.reason ?? null);
  }

  /** Settings -> AI Models, Delete: everyone on the computer uses a downloaded model, so root lets the account that
   *  added it, or an administrator, take it away. An absent entry is no error. */
  async deleteEntry(entry) {
    try {
      await (await this._root1()).removeSharedModel(`${entry.kind}/${entry.id}`);
    } catch (error) {
      if (!/another account/iu.test(String(error?.message))) throw error;
      throw Object.assign(new Error("Another account on this computer downloaded this model, so only that account can delete it."), { code: "MODEL_OF_ANOTHER_ACCOUNT" });
    }
  }
}
