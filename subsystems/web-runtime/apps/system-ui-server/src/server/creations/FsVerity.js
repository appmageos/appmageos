// Fs-verity for installed app images.
//
// A package's signed body carries the fs-verity digest of its EROFS image (sha256, 4 KiB blocks,
// no salt). At install the image file gets fs-verity enabled (it becomes immutable and the kernel
// checks every read against its Merkle tree); Root1 measures the very inode it mounts and
// compares it with that digest (appmage_dbus_server/app_images.py).
//
// fsverityDigest() is the standard computation (Documentation/filesystems/fsverity.rst):
//   Merkle tree: hash each 4096-byte data block (the last one zero-padded); pack the hashes into
//   4096-byte blocks (zero-padded) and hash those, level by level, until one block is left; the
//   root hash is that block's hash (for data of one block, the data block's own hash; for no
//   data, all zeros). The file digest is sha256 of the 256-byte fsverity_descriptor
//   { version 1, hash_algorithm 1, log_blocksize 12, salt_size 0, reserved, data_size (le64),
//     root_hash[64], salt[32], reserved[144] }.
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { open } from "node:fs/promises";
import { promisify } from "node:util";
import { childEnvironment } from "../../../../user-session-server/src/runtime-kit/ChildEnvironment.js";

const execFileAsync = promisify(execFile);
export const VERITY_BLOCK = 4096;
const HASH = 32;
const PER_BLOCK = VERITY_BLOCK / HASH;
const ZERO_BLOCK = Buffer.alloc(VERITY_BLOCK);

const sha = (data) => createHash("sha256").update(data).digest();

/** Hash a level of hashes (concatenated, HASH bytes each) into the next level up. */
function nextLevel(hashes) {
  const count = hashes.length / HASH;
  const out = Buffer.alloc(Math.ceil(count / PER_BLOCK) * HASH);
  for (let i = 0, o = 0; i < count; i += PER_BLOCK, o += HASH) {
    const block = Buffer.alloc(VERITY_BLOCK);
    hashes.copy(block, 0, i * HASH, Math.min(count, i + PER_BLOCK) * HASH);
    sha(block).copy(out, o);
  }
  return out;
}

/** The root hash of `size` bytes whose leaf (data block) hashes are `leaves`. */
function rootFromLeaves(leaves, size) {
  if (size === 0) return Buffer.alloc(HASH);
  let level = leaves;
  while (level.length > HASH) level = nextLevel(level);
  return level;
}

function descriptorDigest(rootHash, size) {
  const d = Buffer.alloc(256);
  d.writeUInt8(1, 0);          // version
  d.writeUInt8(1, 1);          // FS_VERITY_HASH_ALG_SHA256
  d.writeUInt8(12, 2);         // log2(4096)
  d.writeUInt8(0, 3);          // salt size
  d.writeBigUInt64LE(BigInt(size), 8);
  rootHash.copy(d, 16);
  return sha(d).toString("hex");
}

/** fs-verity digest (hex) of a buffer. */
export function fsverityDigest(buffer) {
  const blocks = Math.ceil(buffer.length / VERITY_BLOCK);
  const leaves = Buffer.alloc(blocks * HASH);
  for (let i = 0; i < blocks; i += 1) {
    const start = i * VERITY_BLOCK;
    const end = Math.min(start + VERITY_BLOCK, buffer.length);
    const block = end - start === VERITY_BLOCK ? buffer.subarray(start, end) : Buffer.concat([buffer.subarray(start, end), ZERO_BLOCK.subarray(0, VERITY_BLOCK - (end - start))]);
    sha(block).copy(leaves, i * HASH);
  }
  return descriptorDigest(rootFromLeaves(leaves, buffer.length), buffer.length);
}

/** fs-verity digest (hex) of a byte range of a file, read in pieces. */
export async function fsverityDigestOfFile(file, { start = 0, size } = {}) {
  const handle = await open(file, "r");
  try {
    const total = size ?? (await handle.stat()).size - start;
    const blocks = Math.ceil(total / VERITY_BLOCK);
    const leaves = Buffer.alloc(blocks * HASH);
    const piece = Buffer.alloc(VERITY_BLOCK * 256);
    for (let b = 0; b < blocks; b += 256) {
      const want = Math.min(piece.length, total - b * VERITY_BLOCK);
      piece.fill(0);
      const { bytesRead } = await handle.read(piece, 0, want, start + b * VERITY_BLOCK);
      if (bytesRead !== want) throw Object.assign(new Error("The image is shorter than its size."), { code: "BAD_PACKAGE" });
      for (let i = 0; i < Math.ceil(want / VERITY_BLOCK); i += 1) sha(piece.subarray(i * VERITY_BLOCK, (i + 1) * VERITY_BLOCK)).copy(leaves, (b + i) * HASH);
    }
    return descriptorDigest(rootFromLeaves(leaves, total), total);
  } finally {
    await handle.close();
  }
}

// Enabling, measuring and committing need ioctl(2), which Node does not expose; a short isolated
// Python (always in the image: Root1 is Python) runs one of them on one file and nothing else.
//
// "commit" makes a folder of sealed and plain files, and the folder's own name, survive a power
// cut. Btrfs does not write fs-verity data to its fsync
// log, so after fsync alone a power cut leaves a file that can never be opened again (measured
// 2026-12-17, kernel 7.3.8). Only a transaction commit saves it; Root1 does the same in
// appmage_storage_server/app_content.py commit(). syncfs is the fallback on other file systems.
const PYTHON = "/usr/bin/python3";
// What open() reports when a file's fs-verity data is missing or wrong (EIO, EINVAL, ENODATA,
// EMSGSIZE, EUCLEAN): the same list as Root1's app_content.py.
const DAMAGED = ["5", "22", "61", "90", "117"];
const HELPER = `
import ctypes, fcntl, os, struct, sys
op, path = sys.argv[1], sys.argv[2]
try:
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
except OSError as e:
    sys.stdout.write("OPEN %d %s\\n" % (e.errno, e.strerror)); sys.exit(4)
try:
    if op == "commit":
        for folder, _, names in os.walk(path, onerror=lambda e: (_ for _ in ()).throw(e)):
            for name in names:
                one = os.open(os.path.join(folder, name), os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
                try:
                    os.fsync(one)
                finally:
                    os.close(one)
        os.fsync(fd)
        number = bytearray(8)
        try:
            fcntl.ioctl(fd, 0x80089418, number, True)  # BTRFS_IOC_START_SYNC
            fcntl.ioctl(fd, 0x40089416, bytes(number))  # BTRFS_IOC_WAIT_SYNC
        except OSError as e:
            if e.errno not in (25, 95):
                raise
            libc = ctypes.CDLL(None, use_errno=True)
            if libc.syncfs(fd):
                raise OSError(ctypes.get_errno(), "syncfs")
        sys.stdout.write("OK 1 -\\n"); sys.exit(0)
    if op == "enable":
        arg = struct.pack("<IIIIQIIQ88x", 1, 1, 4096, 0, 0, 0, 0, 0)
        try:
            fcntl.ioctl(fd, 0x40806685, arg)
        except OSError as e:
            if e.errno != 17:  # EEXIST: already enabled
                sys.stdout.write("ERR %d %s\\n" % (e.errno, e.strerror)); sys.exit(2)
    buf = bytearray(struct.pack("<HH", 0, 64) + bytes(64))
    try:
        fcntl.ioctl(fd, 0xC0046686, buf, True)
    except OSError as e:
        sys.stdout.write("ERR %d %s\\n" % (e.errno, e.strerror)); sys.exit(3)
    alg, size = struct.unpack_from("<HH", buf)
    sys.stdout.write("OK %d %s\\n" % (alg, bytes(buf[4:4 + size]).hex()))
finally:
    os.close(fd)
`;

async function runHelper(op, file) {
  let stdout = "";
  try {
    ({ stdout } = await execFileAsync(PYTHON, ["-I", "-S", "-c", HELPER, op, file], { env: childEnvironment(), timeout: 120000 }));
  } catch (error) {
    stdout = String(error.stdout || "");
    const [stage, code, ...rest] = stdout.trim().split(" ");
    if (stage === "OPEN" && DAMAGED.includes(code)) {
      throw Object.assign(new Error("The app's files are damaged; install it again."), { code: "APP_DAMAGED" });
    }
    const unsupported = ["95", "25", "61"].includes(code);
    throw Object.assign(new Error(unsupported ? "This file system can't protect app images with fs-verity." : `fs-verity ${op} failed: ${rest.join(" ") || error.message}`),
      { code: unsupported ? "VERITY_UNSUPPORTED" : "VERITY_FAILED" });
  }
  const [status, alg, digest] = stdout.trim().split(" ");
  if (status !== "OK" || alg !== "1") throw Object.assign(new Error("fs-verity did not report a sha256 digest."), { code: "VERITY_FAILED" });
  return digest;
}

/**
 * The real kernel: enable fs-verity on a closed file (no writer may hold it), return its digest.
 * commit() the version's folder once per installation, after it is put in place and before
 * state.json points at it; measure() of a damaged file throws APP_DAMAGED.
 */
export const kernelVerity = Object.freeze({
  enable: (file) => runHelper("enable", file),
  measure: (file) => runHelper("measure", file),
  commit: async (folder) => { await runHelper("commit", folder); },
});
