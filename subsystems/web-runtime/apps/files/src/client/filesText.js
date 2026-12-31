// How Files writes a size and orders names; Quick Look uses the same.
const UNITS = ["B", "KB", "MB", "GB", "TB", "PB"];

export function formatBytes(bytes) {
  const size = Number(bytes);
  if (!(size > 0)) return "0 B";
  let unit = Math.max(0, Math.min(UNITS.length - 1, Math.floor(Math.log2(size) / 10)));
  let shown = Number((size / 1024 ** unit).toFixed(1));
  if (shown >= 1024 && unit < UNITS.length - 1) { shown = 1; unit++; } // 1023.99 MB is 1 GB, not 1024 MB
  return `${shown} ${UNITS[unit]}`;
}

const names = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
/** Names in the order a person expects: "file2" before "file10", capitals and accents beside their letters. */
export const compareNames = (a, b) => names.compare(a || "", b || "") || (a < b ? -1 : a > b ? 1 : 0);
