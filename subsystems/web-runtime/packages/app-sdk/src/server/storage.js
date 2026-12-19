// Trusted backend-only: the one free-space helper and low-space threshold
// (system-monitor-widgets.md, One resource monitor). Node built-ins only, so hardened daemons (the Box capacity
// worker) can use it without the runtime kit.
export { freeSpaceAt, lowSpaceThreshold, isLowSpace, spaceFromStatfs, LOW_SPACE_FLOOR_BYTES, LOW_SPACE_FRACTION } from "../../../../apps/system-ui-server/src/server/helpers/storage-space.js";
