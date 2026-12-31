import { Logger } from "@appmage/app-sdk/server";
import { ComponentSourceResolver } from "./ComponentCatalog.js";

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return "0 B";
  const k = 1024;
  const sizes = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + " " + sizes[i];
}

const ALL_KINDS = ["container", "vm", "system-container"];
const KINDS = { vm: ["vm"], "incus-vm": ["vm"], "virtual-machine": ["vm"], "system-container": ["system-container"], "incus-container": ["system-container"],
  container: ["container"], oci: ["container"], podman: ["container"] };

/** An engine that isn't on this computer has no images. One that is there and doesn't answer is a failure, never an empty list. */
const absent = (error) => error?.code === "ENOENT";
const noneRead = (cause) => Object.assign(new Error("The images on this computer could not be read. Try again."), { code: "IMAGES_READ_FAILED", cause });

/**
 * ImageManager — Unified Image Discovery and Lifecycle Coordinator
 */
export class ImageManager {
  constructor({ incusProvider, podmanProvider, storage, operationManager, eventBus }) {
    this.storage = storage;
    this.incusProvider = incusProvider;
    this.podmanProvider = podmanProvider;
    this.operationManager = operationManager;
    this.eventBus = eventBus;
    this._inflight = new Set();
    this.log = Logger.getLogger("machines-image-manager");
  }

  /**
   * { images, unread }: the images of CATEGORY, and the kinds ("container", "vm", "system-container") whose engine is here but
   * didn't answer. Their images are missing from the list; it fails only when nothing asked for could be read.
   */
  async listImages(category = "all") {
    const results = [];
    const cachedAliases = new Set();
    const unread = new Map();   // kind -> why

    // 1. OCI Images from Podman (Cached)
    try {
      const ociList = await this.podmanProvider?.listImages?.();
      for (const img of ociList || []) {
        const names = img.Names || [img.Id.substring(0, 12)];
        for (const n of names) cachedAliases.add(n);

        const primaryName = names[0] || img.Id.substring(0, 12);
        results.push({
          id: img.Id,
          name: primaryName,
          type: "container",
          runtimeType: "podman",
          provider: "podman",
          names,
          tag: primaryName.includes(":") ? primaryName.split(":").pop() : "latest",
          sizeBytes: img.Size || 0,
          sizeString: formatBytes(img.Size || 0),
          created: img.Created ? new Date(img.Created * 1000).toISOString() : null,
          status: "cached",
          isCached: true,
          icon: "bi-box",
          description: "Locally cached OCI container image"
        });
      }
    } catch (err) {
      this.log.warn("The app container images could not be read", { code: err.code, error: err.message });
      if (!absent(err)) unread.set("container", err);
    }

    // 2. Incus Images (Cached)
    try {
      const incusList = await this.incusProvider?._request?.("GET", "/1.0/images?recursion=1");
      for (const img of incusList || []) {
        const isVm = img.type === "virtual-machine";
        // A downloaded image has no name of its own: what it was downloaded as says what it is.
        const aliases = (img.aliases || []).map(a => a.name);
        if (!aliases.length && img.update_source?.alias) aliases.push(img.update_source.alias);
        for (const a of aliases) cachedAliases.add(a);

        const primaryName = aliases[0] || img.properties?.description || (isVm ? "Virtual Machine Image" : "System Container Image");
        results.push({
          id: img.fingerprint,
          name: primaryName,
          type: isVm ? "vm" : "system-container",
          runtimeType: isVm ? "incus-vm" : "incus-container",
          provider: "incus",
          names: aliases,
          tag: aliases[0]?.split("/")?.pop() || img.architecture || "latest",
          description: img.properties?.description || (isVm ? "Incus QEMU virtual machine image" : "Incus rootfs system container image"),
          architecture: img.architecture,
          sizeBytes: img.size || 0,
          sizeString: formatBytes(img.size || 0),
          created: img.created_at || null,
          status: "cached",
          isCached: true,
          icon: isVm ? "bi-display" : "bi-box-seam"
        });
      }
    } catch (err) {
      this.log.warn("The VM and system container images could not be read", { code: err.code, error: err.message });
      if (!absent(err)) for (const kind of ["vm", "system-container"]) unread.set(kind, err);
    }

    const cachedCount = results.length;

    // 3. Catalog Presets (Available on-demand)
    const catalogPresets = ComponentSourceResolver.list();
    for (const preset of catalogPresets) {
      const alias = preset.source?.alias || preset.source?.reference || preset.id;
      // If already cached locally, skip catalog duplicate so cached takes precedence
      if (cachedAliases.has(alias) || cachedAliases.has(preset.id)) {
        continue;
      }
      if (preset.source?.type === "appmage-artifact") continue;   // on no image server, so it can't be downloaded here

      const isVm = preset.runtimeType === "incus-vm";
      const isSysContainer = preset.runtimeType === "incus-container";
      const isPodman = preset.runtimeType === "podman";

      const itemType = isVm ? "vm" : (isSysContainer ? "system-container" : "container");
      if (unread.has(itemType)) continue;   // it may be on this computer already

      results.push({
        id: `catalog-${preset.id}-${preset.variantKey || "default"}`,
        catalogId: preset.id,
        variantKey: preset.variantKey,
        name: preset.name,
        type: itemType,
        runtimeType: preset.runtimeType,
        provider: preset.provider,
        names: [alias],
        tag: preset.release || preset.badge || "catalog",
        description: preset.description,
        sizeBytes: 0,
        sizeString: "On-demand pull",
        created: null,
        status: "available",
        isCached: false,
        icon: preset.icon || (isVm ? "bi-display" : (isSysContainer ? "bi-box-seam" : "bi-box")),
        badge: preset.badge,
        profile: preset.profile,
        source: preset.source,
        hardware: preset.hardware
      });
    }

    const availableCount = results.length - cachedCount;

    this.log.info("Reconciled image catalog", {
      total: results.length,
      cached: cachedCount,
      available: availableCount,
      categoryFilter: category
    });

    // 4. The kinds that were asked for
    const kinds = KINDS[category] || ALL_KINDS;
    const missing = kinds.filter(kind => unread.has(kind));
    if (missing.length === kinds.length) throw noneRead(unread.get(missing[0]));
    return { images: results.filter(img => kinds.includes(img.type)), unread: missing };
  }

  /**
   * Start an image pull and return the operation immediately (the pull continues in the background). Progress, completion,
   * failure and cancellation are published as operation events; cancelling aborts the engine request, so a cancelled pull is
   * never later reported as completed.
   */
  async pullImage(type, reference) {
    // App container images are kept in the person's own storage and tell no size beforehand.
    if (type !== "oci") await this.storage?.assertFits({ type: "incus-remote", remote: "images", alias: reference }, { vm: type === "incus-vm", makes: false });
    this.log.info(`Pulling ${type} image '${reference}'`);
    const { id, signal } = this.operationManager.createOperation(
      "image.pull",
      `Pulling ${type} image ${reference}`,
      { type, reference }
    );
    const snapshot = { ...this.operationManager.getOperation(id) };
    const run = this._runPull(id, signal, type, reference).finally(() => this._inflight.delete(run));
    this._inflight.add(run);
    return snapshot;
  }

  /** Resolves when every started pull has settled (tests and graceful shutdown). */
  async whenIdle() {
    while (this._inflight.size) await Promise.allSettled([...this._inflight]);
  }

  async _runPull(id, signal, type, reference) {
    try {
      this.operationManager.updateProgress(id, 10, "Connecting to image registry");

      if (type === "oci") {
        await this.podmanProvider.pullImage(reference, { signal });
      } else if (type === "incus-container" || type === "incus-vm") {
        const isVm = type === "incus-vm";
        const op = await this.incusProvider._request("POST", "/1.0/images", {
          source: {
            type: "image",
            mode: "pull",
            server: "https://images.linuxcontainers.org",
            protocol: "simplestreams",
            alias: String(reference).replace(/^images:/u, ""),
            image_type: isVm ? "virtual-machine" : "container"
          }
        });
        const incusOperation = op?.id || String(op?.operation || "").split("/").pop();
        if (incusOperation) {
          const cancel = () => this.incusProvider._request("DELETE", `/1.0/operations/${encodeURIComponent(incusOperation)}`).catch(() => {});
          if (signal.aborted) cancel();
          else signal.addEventListener("abort", cancel, { once: true });
          try {
            await this.incusProvider.waitOperation(incusOperation, 1800);
          } finally {
            signal.removeEventListener("abort", cancel);
          }
        }
      } else {
        throw new Error(`Unsupported image type: ${type}`);
      }

      if (signal.aborted) return;
      this.operationManager.completeOperation(id, { success: true, reference });
      this.eventBus.publish("image.pulled", {
        source: "machines",
        payload: { type, reference }
      });
    } catch (err) {
      if (signal.aborted) return;   // cancellation already recorded the truthful final state
      this.operationManager.failOperation(id, err);
    }
  }

  async deleteImage(type, id) {
    this.log.info(`Deleting ${type} image '${id}'`);
    if (type === "oci") {
      return await this.podmanProvider.deleteImage(id);
    } else {
      return await this.incusProvider._request("DELETE", `/1.0/images/${encodeURIComponent(id)}`);
    }
  }
}
