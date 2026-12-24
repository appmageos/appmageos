// Other programs of the same account cannot attach to the session server or read its memory (it holds the
// open keyring). The kernel also stops writing core dumps of it. Development images keep both.
import { access } from "node:fs/promises";

const PR_SET_DUMPABLE = 4;

export async function makeUndumpable({ developmentMarker = "/usr/lib/appmage/development-mode", load = () => import("bun:ffi") } = {}) {
  if (await access(developmentMarker).then(() => true, () => false)) return false;
  const { dlopen, FFIType } = await load();
  const libc = dlopen("libc.so.6", { prctl: { args: [FFIType.i32, FFIType.u64, FFIType.u64, FFIType.u64, FFIType.u64], returns: FFIType.i32 } });
  return libc.symbols.prctl(PR_SET_DUMPABLE, 0, 0, 0, 0) === 0;
}
