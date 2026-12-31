// The Assistant sandbox's seccomp filter (design §14), as the raw classic-BPF
// program `setpriv --seccomp-filter <file>` loads.
//
// It is a deny list on top of the namespaces, Landlock and no_new_privs, for the kernel
// interfaces a confined shell has no business with:
// - the kernel keyring (keyctl, add_key, request_key), which is not mount-namespaced;
// - pushing input into the terminal (ioctl TIOCSTI / TIOCLINUX);
// - new namespaces (unshare, setns, clone3 with namespace flags is not inspectable, so
//   bwrap's --disable-userns covers user namespaces);
// - bpf, perf_event_open, userfaultfd, io_uring, kexec, kernel modules, open_by_handle_at.
// The listed calls are refused with EPERM, as are x32 calls. FILTERS has a table for each
// architecture AppMageOS runs on. Only a call from another processor's table ends the program
// (SIGSYS), which SandboxBlock.js explains to the Assistant. Without a table for the machine the
// sandbox does not start.

const BPF_LD = 0x00, BPF_W = 0x00, BPF_ABS = 0x20, BPF_JMP = 0x05, BPF_JEQ = 0x10, BPF_JGE = 0x30, BPF_K = 0x00, BPF_RET = 0x06;
const SECCOMP_RET_ALLOW = 0x7fff0000;
const SECCOMP_RET_ERRNO = 0x00050000;
const SECCOMP_RET_KILL_PROCESS = 0x80000000;
const EPERM = 1;
const X32_SYSCALL_BIT = 0x40000000;
/** What a shell reports for a program ended by SIGSYS (128 + 31). */
export const UNKNOWN_CALL_STATUS = 159;

// Per process.arch: the kernel's AUDIT_ARCH_* value and its call numbers (asm/unistd_64.h for
// x86_64, asm-generic/unistd.h for aarch64). Every table names the same calls.
export const FILTERS = Object.freeze({
  x64: Object.freeze({
    auditArch: 0xc000003e, x32: true, ioctl: 16,
    denied: Object.freeze({
      keyctl: 250, add_key: 248, request_key: 249,
      unshare: 272, setns: 308,
      bpf: 321, perf_event_open: 298, userfaultfd: 323,
      io_uring_setup: 425, io_uring_enter: 426, io_uring_register: 427,
      kexec_load: 246, kexec_file_load: 320,
      init_module: 175, finit_module: 313, delete_module: 176,
      open_by_handle_at: 304,
    }),
  }),
  arm64: Object.freeze({
    auditArch: 0xc00000b7, x32: false, ioctl: 29,
    denied: Object.freeze({
      keyctl: 219, add_key: 217, request_key: 218,
      unshare: 97, setns: 268,
      bpf: 280, perf_event_open: 241, userfaultfd: 282,
      io_uring_setup: 425, io_uring_enter: 426, io_uring_register: 427,
      kexec_load: 104, kexec_file_load: 294,
      init_module: 105, finit_module: 273, delete_module: 106,
      open_by_handle_at: 265,
    }),
  }),
});
export const DENIED_IOCTLS = Object.freeze({ TIOCSTI: 0x5412, TIOCLINUX: 0x541c });

function insn(code, jt, jf, k) {
  return { code, jt, jf, k: k >>> 0 };
}

/**
 * @param {string} [arch] process.arch of the machine the sandbox runs on
 * @returns {Buffer} the filter as `struct sock_filter[]`, little-endian
 * @throws when there is no table for that architecture
 */
export function buildSeccompFilter(arch = process.arch) {
  if (!Object.hasOwn(FILTERS, arch)) throw new Error(`no system call filter for the processor architecture "${arch}"`);
  const { auditArch, x32, ioctl, denied } = FILTERS[arch];
  const program = [];
  const deny = () => insn(BPF_RET | BPF_K, 0, 0, SECCOMP_RET_ERRNO | EPERM);
  const allow = () => insn(BPF_RET | BPF_K, 0, 0, SECCOMP_RET_ALLOW);
  // seccomp_data: nr @0, arch @4, instruction_pointer @8, args[6] @16 (8 bytes each).
  program.push(insn(BPF_LD | BPF_W | BPF_ABS, 0, 0, 4));
  program.push(insn(BPF_JMP | BPF_JEQ | BPF_K, 1, 0, auditArch));
  program.push(insn(BPF_RET | BPF_K, 0, 0, SECCOMP_RET_KILL_PROCESS));
  program.push(insn(BPF_LD | BPF_W | BPF_ABS, 0, 0, 0));
  if (x32) {
    program.push(insn(BPF_JMP | BPF_JGE | BPF_K, 0, 1, X32_SYSCALL_BIT));
    program.push(deny());
  }
  for (const nr of Object.values(denied)) {
    program.push(insn(BPF_JMP | BPF_JEQ | BPF_K, 0, 1, nr));
    program.push(deny());
  }
  // ioctl(fd, request): the request is args[1], whose low 32 bits are at offset 24.
  const ioctls = Object.values(DENIED_IOCTLS);
  program.push(insn(BPF_JMP | BPF_JEQ | BPF_K, 0, ioctls.length * 2 + 1, ioctl));
  program.push(insn(BPF_LD | BPF_W | BPF_ABS, 0, 0, 24));
  for (const request of ioctls) {
    program.push(insn(BPF_JMP | BPF_JEQ | BPF_K, 0, 1, request));
    program.push(deny());
  }
  program.push(allow());
  const buffer = Buffer.alloc(program.length * 8);
  program.forEach((ins, i) => {
    buffer.writeUInt16LE(ins.code, i * 8);
    buffer.writeUInt8(ins.jt, i * 8 + 2);
    buffer.writeUInt8(ins.jf, i * 8 + 3);
    buffer.writeUInt32LE(ins.k, i * 8 + 4);
  });
  return buffer;
}
