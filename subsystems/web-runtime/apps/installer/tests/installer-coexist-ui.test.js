import test from "node:test";
import { installOptions, optionText, renderInstallOptions, attachInstallOptionEvents } from "../src/client/components/InstallOptions.js";
import { INSTALLER_ERROR_CODES, installerErrorSentence } from "../src/client/components/installerErrors.js";
import assert from "node:assert/strict";
import { isCoexistCandidate, renderDiskList } from "../src/client/components/DiskTargetSelector.js";
import {
  shrinkCandidates,
  clampBytes,
  defaultStrategy,
  canConfirmStrategy,
  diskUsageSegments,
  computeShrink,
  maxAvailableBytes,
  ROUGH_REQUIRED_BYTES,
  SHRINK_MIN_REMAINING_BYTES,
  COEXIST_FREE_SPACE_MARGIN_BYTES,
  renderStrategyForm,
  attachStrategyEvents
} from "../src/client/components/CoexistencePanel.js";

const GIB = 1024 ** 3;
const ESP_PARTTYPE = "c12a7328-f81f-11d2-ba4b-00a0c93ec93b";

test("strategy defaults fit the independent daemon margin formula and integer RPC schema", () => {
  for (const free of [0, 2 * GIB, 4.83 * GIB, ROUGH_REQUIRED_BYTES, 40 * GIB]) {
    for (const size of [SHRINK_MIN_REMAINING_BYTES, 30 * GIB, 45 * GIB]) {
      const disk = windowsDisk({ freeBytes: free }); disk.children[2].size = size;
      const strategy = defaultStrategy(disk);
      const freed = strategy.shrink ? strategy.shrink.fromBytesApprox - strategy.shrink.toBytes : 0;
      assert.equal(Number.isInteger(strategy.useFreeSpaceBytes), true);
      assert.ok(strategy.useFreeSpaceBytes <= Math.max(Math.floor(free + freed) - COEXIST_FREE_SPACE_MARGIN_BYTES, 0));
      if (free - COEXIST_FREE_SPACE_MARGIN_BYTES >= ROUGH_REQUIRED_BYTES) assert.equal(strategy.shrink, null);
      if (strategy.shrink) { assert.ok(Number.isInteger(strategy.shrink.toBytes)); assert.ok(strategy.shrink.toBytes >= SHRINK_MIN_REMAINING_BYTES); }
    }
  }
});

test("default shrink uses the same largest candidate used to calculate capacity", () => {
  const disk = windowsDisk({ freeBytes: 0 });
  disk.children.push({ ...disk.children[2], path: "/dev/vdb4", size: 60 * GIB });
  disk.detectedOperatingSystems.push({ name: "Synthetic Linux", partition: "/dev/vdb4" });
  assert.equal(defaultStrategy(disk).shrink.partition, "/dev/vdb4");
});

function windowsDisk({ freeBytes = 20 * GIB } = {}) {
  return {
    stableId: "SERIAL-1",
    path: "/dev/vdb",
    size: 40 * GIB,
    eligible: true,
    ineligibleReasons: [],
    estimatedFreeBytes: freeBytes,
    detectedOperatingSystems: [{ name: "Windows", kind: "windows", confidence: "high", partition: "/dev/vdb3" }],
    children: [
      { type: "part", path: "/dev/vdb1", parttype: ESP_PARTTYPE, fstype: "vfat" },
      { type: "part", path: "/dev/vdb2", parttype: "e3c9e316-0b5c-4db8-817d-f92df00215ae", fstype: null },
      { type: "part", path: "/dev/vdb3", parttype: "ebd0a0a2-b9e5-4433-87c0-68b6b72699c7", fstype: "ntfs", label: "Windows", size: 30 * GIB }
    ]
  };
}

test("isCoexistCandidate requires both an ESP and a detected OS", () => {
  assert.equal(isCoexistCandidate(windowsDisk()), true);
  assert.equal(isCoexistCandidate({ ...windowsDisk(), detectedOperatingSystems: [] }), false);
  assert.equal(isCoexistCandidate({ ...windowsDisk(), children: windowsDisk().children.filter(c => c.parttype !== ESP_PARTTYPE) }), false);
});

test("renderDiskList offers an 'Install alongside' action only for coexist candidates with enough free space", () => {
  const withSpace = renderDiskList([windowsDisk({ freeBytes: 20 * GIB })]);
  assert.match(withSpace, /data-plan-coexist="SERIAL-1"/);
  assert.match(withSpace, /Install alongside Windows/);

  // No headroom at all to shrink into either -- genuinely too tight,
  // not just "free space alone is low" (see the next test for that).
  const tooTight = windowsDisk({ freeBytes: 2 * GIB });
  tooTight.children[2].size = SHRINK_MIN_REMAINING_BYTES;
  assert.doesNotMatch(renderDiskList([tooTight]), /data-plan-coexist/);
});

test("renderDiskList still offers 'Install alongside' when free space alone is low but a shrink could make room", () => {
  // Regression, confirmed live 2026-08-21: this used to only check
  // estimatedFreeBytes, hiding the button on exactly the disks the
  // shrink flow exists for -- Windows and Ubuntu both default to
  // full-disk installs, so near-zero free space alongside an existing
  // OS is the COMMON case, not an edge case. A real fixture disk (45GB
  // Ubuntu on a 50GB disk, ~4.5GB free) showed only "Erase & install"
  // in the actual UI because of this.
  const tightButShrinkable = windowsDisk({ freeBytes: 2 * GIB }); // partition stays the full 30GiB default
  const html = renderDiskList([tightButShrinkable]);
  assert.match(html, /data-plan-coexist="SERIAL-1"/);
});

test("renderDiskList always offers erase install regardless of coexist eligibility", () => {
  const html = renderDiskList([windowsDisk()]);
  assert.match(html, /data-plan-target="SERIAL-1"/);
  assert.match(html, /Erase &amp; install/);
});

test("renderDiskList shows a clear empty state and never leaves a bare erase button with no target", () => {
  assert.match(renderDiskList([]), /No drives were found\. Connect a drive and select Refresh\./);
});

test("renderDiskList explains why a disk is protected", () => {
  const protectedDisk = { ...windowsDisk(), eligible: false, ineligibleReasons: ["running-system-source"] };
  const html = renderDiskList([protectedDisk]);
  assert.match(html, /AppMageOS is running from this drive, so it can&#39;t be used\./);
  assert.match(html, /data-plan-target="SERIAL-1" disabled/);
});

test("shrinkCandidates only offers partitions that are both a detected OS and a shrinkable filesystem", () => {
  const disk = windowsDisk();
  const candidates = shrinkCandidates(disk);
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].partition, "/dev/vdb3");
  assert.equal(candidates[0].maxShrinkToBytes, 30 * GIB - SHRINK_MIN_REMAINING_BYTES);
});

test("maxAvailableBytes reports the real max freed by shrink, not a flat SHRINK_MIN_REMAINING_BYTES regardless of partition size", () => {
  // Regression, confirmed live 2026-08-21: this used to compute
  // `c.sizeBytes - c.maxShrinkToBytes`, which algebraically always
  // equals exactly SHRINK_MIN_REMAINING_BYTES (maxShrinkToBytes is
  // itself `c.sizeBytes - SHRINK_MIN_REMAINING_BYTES`, so subtracting
  // it back out just cancels sizeBytes) -- a disk's real shrink
  // potential never affected the reported number at all. A 45GiB
  // partition can free up to 25GiB (down to the 20GiB floor); the old
  // formula reported a flat 20GiB no matter the partition's real size.
  const disk = windowsDisk({ freeBytes: 5 * GIB });
  disk.children[2].size = 45 * GIB; // the Windows/OS partition
  const maxFreed = 45 * GIB - SHRINK_MIN_REMAINING_BYTES; // 25GiB
  assert.equal(maxAvailableBytes(disk), 5 * GIB + maxFreed);
});

test("computeShrink's requested amount always survives the daemon's own available-space check, even at the proposed default", () => {
  // Regression, confirmed live 2026-08-21: selecting the full amount
  // defaultStrategy() proposed and clicking Continue failed with
  // "target too small" every time. Root cause: computeShrink() shrank
  // by EXACTLY enough to reach useFreeSpaceBytes with zero slack, but
  // the daemon (appmage-installerd.py's CreateCoexistPlan) always
  // subtracts COEXIST_FREE_SPACE_MARGIN_BYTES from available space at
  // plan-creation time (GPT/alignment headroom) -- landing exactly on
  // the boundary meant the daemon's own `available` was always exactly
  // margin-bytes short of what got requested. This test runs the
  // client's own numbers through the daemon's real formula
  // (mkosi.extra/usr/lib/appmage/appmage-installerd.py's
  // `available = estimatedFreeBytes + freed_bytes - COEXIST_FREE_SPACE_MARGIN_BYTES`)
  // to prove a client-approved strategy can never actually be rejected
  // as too small.
  const disk = windowsDisk({ freeBytes: 4.83 * GIB });
  // Large enough that shrinking can reach the 37 GiB minimum (10 GiB slots, 15 GiB var).
  disk.children[2].size = 70 * GIB;
  const strategy = defaultStrategy(disk);
  assert.ok(canConfirmStrategy({ strategy }));
  const freedBytes = strategy.shrink.fromBytesApprox - strategy.shrink.toBytes;
  const daemonAvailable = disk.estimatedFreeBytes + freedBytes - COEXIST_FREE_SPACE_MARGIN_BYTES;
  assert.ok(
    strategy.useFreeSpaceBytes <= daemonAvailable,
    `requested ${strategy.useFreeSpaceBytes} must not exceed the daemon's own available (${daemonAvailable})`
  );
});

test("shrinkCandidates excludes a partition that's already too close to the safety floor", () => {
  const disk = windowsDisk();
  disk.children[2].size = SHRINK_MIN_REMAINING_BYTES; // no headroom at all
  assert.equal(shrinkCandidates(disk).length, 0);
});

test("shrinkCandidates never offers the ESP or MSR partitions, even if mislabeled", () => {
  const disk = windowsDisk();
  disk.detectedOperatingSystems.push({ name: "Windows", kind: "windows", confidence: "high", partition: "/dev/vdb1" });
  const candidates = shrinkCandidates(disk);
  assert.ok(candidates.every(c => c.partition !== "/dev/vdb1"));
});

test("clampBytes bounds a value to [min, max] inclusive", () => {
  assert.equal(clampBytes(5 * GIB, 1 * GIB, 10 * GIB), 5 * GIB);
  assert.equal(clampBytes(-5, 1 * GIB, 10 * GIB), 1 * GIB);
  assert.equal(clampBytes(999 * GIB, 1 * GIB, 10 * GIB), 10 * GIB);
});

test("defaultStrategy proposes the full required minimum when free space alone already covers it, without proposing a shrink", () => {
  // freeBytes alone (40GiB) already exceeds the minimum (31GiB), so no
  // shrink should be proposed at all -- shrinking is something the user
  // opts into by moving the slider further, not something a first
  // default silently assumes when it isn't needed.
  const strategy = defaultStrategy(windowsDisk({ freeBytes: 40 * GIB }));
  assert.ok(strategy.useFreeSpaceBytes >= ROUGH_REQUIRED_BYTES);
  assert.equal(strategy.shrink, null);
});

test("defaultStrategy reaches into shrink potential when free space alone can't cover even the minimum", () => {
  // Regression: DiskTargetSelector's own coexist-candidate gate already
  // accounts for shrink potential (a disk with little free space but a
  // real shrinkable OS partition legitimately reaches this screen --
  // see the Ubuntu full-disk fixture, the mandatory real-world case
  // since Windows and Ubuntu both default to full-disk installs), so
  // the default proposed here should too, rather than landing on an
  // already-invalid default the user has to manually fix before
  // Continue even becomes clickable.
  const disk = windowsDisk({ freeBytes: 2 * GIB });
  disk.children[2].size = SHRINK_MIN_REMAINING_BYTES + ROUGH_REQUIRED_BYTES;
  const strategy = defaultStrategy(disk);
  assert.ok(strategy.useFreeSpaceBytes >= ROUGH_REQUIRED_BYTES);
  assert.ok(strategy.shrink, "should propose shrinking since free space alone isn't enough");
  assert.equal(canConfirmStrategy({ strategy }), true);
});

test("defaultStrategy never proposes more than what's actually achievable when there's no shrink candidate at all", () => {
  // Regression test for a real bug caught here: it used to clamp *up*
  // to the required minimum even when less was actually free (and no
  // shrink was possible to make up the difference).
  const disk = windowsDisk({ freeBytes: 5 * GIB });
  disk.detectedOperatingSystems = []; // no shrink candidates without a detected OS
  const strategy = defaultStrategy(disk);
  assert.ok(strategy.useFreeSpaceBytes <= 5 * GIB);
  assert.equal(strategy.shrink, null);
  assert.equal(canConfirmStrategy({ strategy }), false);
});

test("canConfirmStrategy accepts a sound split on its own (Install now's dialog is the confirmation)", () => {
  const strategy = { useFreeSpaceBytes: ROUGH_REQUIRED_BYTES, shrink: null };
  assert.equal(canConfirmStrategy({ strategy }), true);
});

test("canConfirmStrategy rejects a below-minimum space selection", () => {
  const strategy = { useFreeSpaceBytes: ROUGH_REQUIRED_BYTES - 1, shrink: null };
  assert.equal(canConfirmStrategy({ strategy }), false);
});

test("canConfirmStrategy rejects a shrink target that isn't actually smaller than the current size", () => {
  const strategy = {
    useFreeSpaceBytes: ROUGH_REQUIRED_BYTES,
    shrink: { partition: "/dev/vdb3", fromBytesApprox: 10 * GIB, toBytes: 10 * GIB }
  };
  assert.equal(canConfirmStrategy({ strategy }), false);
});

test("diskUsageSegments accounts for every byte on the disk exactly once", () => {
  const disk = { size: 100 * GIB, estimatedFreeBytes: 30 * GIB };
  const strategy = { useFreeSpaceBytes: 10 * GIB, shrink: null };
  const seg = diskUsageSegments(disk, strategy);
  assert.equal(seg.usedByOther, 70 * GIB);
  assert.equal(seg.appmageBytes, 10 * GIB);
  assert.equal(seg.remainingFree, 20 * GIB);
  assert.equal(seg.usedByOther + seg.appmageBytes + seg.remainingFree, disk.size);
});

test("diskUsageSegments folds a shrink's freed space out of the 'used by other OS' segment", () => {
  const disk = { size: 100 * GIB, estimatedFreeBytes: 5 * GIB };
  const strategy = { useFreeSpaceBytes: 20 * GIB, shrink: { partition: "/dev/vdb3", fromBytesApprox: 90 * GIB, toBytes: 65 * GIB } };
  const seg = diskUsageSegments(disk, strategy);
  // 25GiB freed by the shrink -- "used by other OS" must shrink to reflect it.
  assert.equal(seg.usedByOther, 70 * GIB);
  assert.equal(seg.appmageBytes, 20 * GIB);
  assert.equal(seg.remainingFree, 10 * GIB);
});

test("diskUsageSegments' otherOsBytes always equals the shrink target exactly, even when usedByOther (which includes ESP/other overhead) doesn't", () => {
  // Regression, confirmed live 2026-08-20: the usage bar's legend showed
  // "Ubuntu 22.04 LTS · 26.0 GiB" (usedByOther, a residual that silently
  // includes the ESP) right next to a shrink note that correctly said
  // "shrink ubuntu-root down to 25.5 GiB" (the real partition size) for
  // the exact same state -- same class of "two numbers for one fact"
  // confusion the single-slider fix was supposed to eliminate entirely,
  // just relocated. A disk with a real ~0.5GiB ESP overhead reproduces
  // it: usedByOther and otherOsBytes must differ (proving this disk
  // shape actually exercises the bug), but otherOsBytes must exactly
  // match the shrink's own toBytes regardless.
  const disk = windowsDisk({ freeBytes: 1 * GIB });
  disk.children.push({ type: "part", path: "/dev/vdb4", parttype: "unrelated", size: 0.5 * GIB }); // e.g. a recovery partition, not free/Windows/ESP
  const strategy = { useFreeSpaceBytes: 15 * GIB, shrink: { partition: "/dev/vdb3", fromBytesApprox: 30 * GIB, toBytes: 25.5 * GIB } };
  const seg = diskUsageSegments(disk, strategy);
  assert.equal(seg.otherOsBytes, 25.5 * GIB);
  assert.notEqual(seg.usedByOther, seg.otherOsBytes, "test fixture should actually reproduce the discrepancy usedByOther has vs. the real OS partition size");
});

test("diskUsageSegments never lets AppMageOS's segment exceed what's actually available", () => {
  const disk = { size: 100 * GIB, estimatedFreeBytes: 10 * GIB };
  const strategy = { useFreeSpaceBytes: 999 * GIB, shrink: null };
  const seg = diskUsageSegments(disk, strategy);
  assert.equal(seg.appmageBytes, 10 * GIB);
  assert.equal(seg.remainingFree, 0);
});

// Sizes read the way drives are sold (decimal GB), never GiB.
test("drive sizes are shown in decimal GB, not GiB", async () => {
  const { gb } = await import("../src/client/components/format.js");
  assert.equal(gb(64 * 1000 ** 3), "64 GB");
  assert.equal(gb(37 * 1024 ** 3), "39.7 GB");
  const html = renderDiskList([windowsDisk()]);
  assert.match(html, /\d GB/);
  assert.doesNotMatch(html, /GiB/);
  const disk = windowsDisk();
  const strategy = defaultStrategy(disk);
  assert.doesNotMatch(renderStrategyForm(disk, strategy), /GiB/);
});

test("a drive the service refuses is grey with the reason and Check again, for every code", () => {
  const roomy = (alongside) => ({ ...windowsDisk({ freeBytes: 60 * GIB }), size: 100 * GIB, alongside });
  const open = installOptions([roomy({ refused: null })]).options.find(option => option.kind === "coexist");
  assert.equal(open.available && open.recommended, true);
  for (const code of INSTALLER_ERROR_CODES) {
    const disk = roomy({ refused: code });
    const offered = installOptions([disk]);
    const card = offered.options.find(option => option.kind === "coexist");
    assert.equal(card.available, false, code); assert.notEqual(card.recommended, true, code);
    assert.equal(optionText(card).line, installerErrorSentence(code, { disk }), code);
    const html = renderInstallOptions(offered, null);
    assert.match(html, /data-check-alongside/, code);
  }
  assert.doesNotMatch(renderInstallOptions(installOptions([roomy({ refused: null })]), null), /data-check-alongside/);
  // "Check again" reads the drives anew.
  let asked = 0;
  const button = { addEventListener: (_type, run) => run({ preventDefault() {} }) };
  attachInstallOptionEvents({ querySelectorAll: selector => (selector === "[data-check-alongside]" ? [button] : []) }, () => {}, () => { asked += 1; });
  assert.equal(asked, 1);
});

// The installer service has tried every size it offers; the page shows these and nothing between.
const offeredDisk = (choices, { partition = "/dev/vdb3", roomBytes = 150 * GIB } = {}) => {
  const disk = { ...windowsDisk({ freeBytes: 75 * GIB }), size: 256 * GIB };
  disk.children[2].size = 180 * GIB;
  disk.alongside = { refused: null, space: { partition, roomBytes, stepBytes: 2 * GIB, choices } };
  return disk;
};
const PIECES = [{ bytes: 37 * GIB, toBytes: null }, { bytes: 50 * GIB, toBytes: null }, { bytes: 51 * GIB, toBytes: 179 * GIB }, { bytes: 100 * GIB, toBytes: 120 * GIB }];

test("with free space in pieces the page starts with the largest size that leaves Windows as it is, not with the sum", () => {
  const disk = offeredDisk(PIECES);
  assert.deepEqual(defaultStrategy(disk), { useFreeSpaceBytes: 50 * GIB, shrink: null });
  const html = renderStrategyForm(disk, defaultStrategy(disk));
  assert.match(html, new RegExp(`min="${37 * GIB}" max="${100 * GIB}" step="${2 * GIB}" value="${50 * GIB}"`));
  assert.match(html, /Your existing system is not touched/);
});

test("the slider gives only sizes the service offered, each with its own shrink", () => {
  const disk = offeredDisk(PIECES), strategy = defaultStrategy(disk), listeners = {};
  const range = { value: "0", max: String(100 * GIB), addEventListener: (type, run) => { listeners[type] = run; } };
  attachStrategyEvents({ querySelector: selector => (selector === "#coexist-space-range" ? range : { style: {}, textContent: "" }) }, disk, strategy, () => {});
  for (let size = 30; size <= 110; size += 1) {
    range.value = String(size * GIB); listeners.input();
    const choice = PIECES.find(one => one.bytes === strategy.useFreeSpaceBytes);
    assert.ok(choice, String(size));
    assert.deepEqual(strategy.shrink, choice.toBytes ? { partition: "/dev/vdb3", fromBytesApprox: 180 * GIB, toBytes: choice.toBytes } : null);
    assert.equal(canConfirmStrategy({ strategy }), true);
  }
});

test("without a size that leaves Windows as it is, the page starts near three times the minimum", () => {
  const shrinking = PIECES.slice(2);
  assert.deepEqual(defaultStrategy(offeredDisk(shrinking)), { useFreeSpaceBytes: 100 * GIB, shrink: { partition: "/dev/vdb3", fromBytesApprox: 180 * GIB, toBytes: 120 * GIB } });
});

test("a Windows that can't be made smaller isn't promised to be, and no size at all greys the card out", () => {
  const fixed = offeredDisk(PIECES.slice(0, 2), { partition: null });
  assert.doesNotMatch(renderStrategyForm(fixed, defaultStrategy(fixed)), /data-shrink-note|after resizing/);
  const card = installOptions([offeredDisk([], { partition: null, roomBytes: 20 * GIB })], {}).options.find(option => option.kind === "coexist");
  assert.equal(card.available, false);
  assert.match(optionText(card).line, /only 21\.5 GB can be made free/);
});
