// What a download is doing, in words (B-DL in the Browser's docs/usage.md). Shared by the Browser and by
// the desktop, which reports downloads from app windows.

/** No data for this long is shown as waiting. */
export const STALL_MS = 15_000;

/** Entries stored before 2026-12-17 have no `state`. */
export function downloadState(item = {}) {
  if (item.failed) return "failed";
  return item.state || (item.progress >= 1 ? "completed" : "downloading");
}

export function isActiveDownload(item) {
  return !["completed", "failed"].includes(downloadState(item));
}

/** Decimal units, as the download page and disk makers use. */
export function formatBytes(bytes, language = globalThis.document?.documentElement?.lang) {
  const units = ["byte", "kilobyte", "megabyte", "gigabyte", "terabyte"];
  let value = Math.max(0, Number(bytes) || 0);
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) { value /= 1000; unit += 1; }
  return new Intl.NumberFormat(language || undefined, {
    style: "unit", unit: units[unit], unitDisplay: "short", maximumFractionDigits: unit > 2 ? 2 : 0
  }).format(value);
}

/** Whether `totalBytes` is known not to fit. An unknown size or free space never blocks. */
export function exceedsSpace(totalBytes, availableBytes) {
  return totalBytes > 0 && Number.isFinite(availableBytes) && totalBytes > availableBytes;
}

export function downloadText(item, t) {
  const total = item.totalBytes > 0 ? formatBytes(item.totalBytes) : "";
  switch (downloadState(item)) {
    case "completed": return t("Completed");
    case "failed":
      switch (item.reason) {
        case "space": return t("Not enough space: this needs {size} and {free} is free.", { size: total, free: formatBytes(item.availableBytes) });
        case "network": return t("The connection was lost before the download finished.");
        case "destination": return t("The file could not be saved in the Downloads folder.");
        case "cancelled": return t("Cancelled");
        case "interrupted": return t("The download stopped before it finished.");
        default: return t("Failed");
      }
    case "starting":
    case "checking": return total ? t("Starting download of {size}…", { size: total }) : t("Starting…");
    case "paused": return t("Paused: no internet connection. {received} saved so far", { received: formatBytes(item.receivedBytes) });
    default: {
      const received = formatBytes(item.receivedBytes);
      if (item.stalled) return t("Waiting for data… {received} saved so far", { received });
      if (!total) return received;
      return t("{received} of {total} ({percent}%)", { received, total, percent: Math.floor((item.progress || 0) * 100) });
    }
  }
}
