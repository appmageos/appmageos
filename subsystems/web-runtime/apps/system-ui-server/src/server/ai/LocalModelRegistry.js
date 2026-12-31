// subsystems/web-runtime/apps/system-ui-server/src/server/ai/LocalModelRegistry.js
//
// Phase 1 (local-ai-engine-architecture.md §5 point 4): disk truth wins over persisted/in-memory
// state at every reconciliation, mirroring Appbuilder's ModelRegistry._reconcileAllModels()
// design intent (§1) -- catches crashed downloads, manually-deleted files, and manually-placed
// files uniformly, applied here to the real shared /var/lib/appmage/ai-models/ layout instead of
// a bespoke state file.

import { stat } from "node:fs/promises";
import { ENGLISH_VOICES } from "./SpeechModels.js";
import { speechFolder } from "./LocalSpeech.js";
import { BaseClass, SharedStores } from "../../../../user-session-server/src/runtime-kit/index.js";
import { LOCAL_MODEL_CATALOG } from "./LocalModelCatalog.js";
import { LocalModelDownloadService } from "./LocalModelDownloadService.js";

export const ModelState = Object.freeze({
  NOT_DOWNLOADED: "not-downloaded",
  DOWNLOADING: "downloading",
  DOWNLOADED: "downloaded",
  ERROR: "error",
});

export class LocalModelRegistry extends BaseClass {
  constructor(appServer, { stores = new SharedStores(), catalog = LOCAL_MODEL_CATALOG } = {}) {
    super(appServer);
    this.stores = stores;
    this.catalog = catalog;
    // In-memory overlay for transient states between reconciles (DOWNLOADING while a job is
    // in flight, ERROR with a reason) -- disk truth from reconcile() always wins once it runs.
    this._overlay = new Map(); // id -> { state, reason?, variant? }
  }

  /** Only what root has proven is there (SharedStores): a file with the right name isn't enough. */
  async _allFilesPresent(entry, variant) {
    if (entry.bundled && (entry.kind === "stt" || entry.kind === "tts")) {
      // Root-owned immutable image content, already verified at staging.
      const files = Object.entries(variant.fileBytes);
      if (entry.family === "phonon") {
        for (const [name, [bytes]] of Object.entries(ENGLISH_VOICES)) files.push([name, bytes]);
      }
      for (const [name, bytes] of files) {
        const info = await stat(speechFolder(entry.id) + "/" + name).catch(() => null);
        if (!info?.isFile() || info.uid !== 0 || info.size !== bytes) return false;
      }
      return true;
    }
    const files = LocalModelDownloadService.filesForVariant(variant).map((file) => file.fileName);
    return this.stores.hasModel(entry.kind, entry.id, files, variant.archive ? variant.archiveDir : null);
  }

  /** Which variant (if any) of this entry is fully present on disk -- the largest/best-fitting
   * one found wins if more than one happens to be present, matching the eligibility service's
   * own "prefer the best-fitting variant" convention. */
  async _installedVariant(entry) {
    const present = [];
    for (const variant of entry.variants || []) {
      if (await this._allFilesPresent(entry, variant)) present.push(variant);
    }
    if (present.length === 0) return null;
    return present.sort((a, b) => (b.ramRequiredMB || 0) - (a.ramRequiredMB || 0))[0];
  }

  /** Disk-truth reconciliation across the whole catalog. Call at orchestrator boot, and any time
   * a caller needs to be certain state reflects reality rather than the in-memory overlay (e.g.
   * after an external process may have touched the shared directory). */
  async reconcile() {
    const next = new Map();
    for (const entry of this.catalog) {
      const variant = await this._installedVariant(entry);
      if (variant) {
        next.set(entry.id, { state: ModelState.DOWNLOADED, variant });
        continue;
      }
      // Disk says not present. Preserve an in-flight DOWNLOADING/ERROR overlay entry rather than
      // stomping it back to NOT_DOWNLOADED mid-download -- reconcile() only ever *demotes* a
      // stale DOWNLOADED claim, it doesn't fight an active download's own state transitions.
      const existing = this._overlay.get(entry.id);
      if (existing && (existing.state === ModelState.DOWNLOADING || existing.state === ModelState.ERROR)) {
        next.set(entry.id, existing);
      } else {
        next.set(entry.id, { state: ModelState.NOT_DOWNLOADED });
      }
    }
    this._overlay = next;
    return this.getAllStates();
  }

  getState(id) {
    return this._overlay.get(id) || { state: ModelState.NOT_DOWNLOADED };
  }

  getAllStates() {
    const result = {};
    for (const entry of this.catalog) result[entry.id] = this.getState(entry.id);
    return result;
  }

  /** `phase`: "downloading", or "waiting-for-network" while the transfer is paused until the
   *  internet is back; still DOWNLOADING, so nothing starts it a second time. */
  markDownloading(id, phase = "downloading") {
    this._overlay.set(id, { state: ModelState.DOWNLOADING, phase });
  }

  /** `code`: a DownloadFailedError code when there is one; the UI words the failure from it. */
  markError(id, reason, code = null) {
    this._overlay.set(id, { state: ModelState.ERROR, reason: String(reason), ...(code ? { code } : {}) });
  }

  /** A cancelled download: back to "not downloaded" (the next reconcile keeps it that way). */
  markNotDownloaded(id) {
    this._overlay.delete(id);
  }

  markDownloaded(id, variant) {
    this._overlay.set(id, { state: ModelState.DOWNLOADED, variant });
  }
}
