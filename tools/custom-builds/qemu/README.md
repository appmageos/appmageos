# Dev VM QEMU

Host only. Run `just build-dev-qemu`. The recipe takes Ubuntu QEMU source
at the installed qemu-system-x86 version (currently 1:8.2.2+ds-0ubuntu1.18)
and writes the binary to .runtime/qemu-dev. See the
[capture design](../../../project/docs/architecture/specs/capture-backend.md).

0001-virtio-gpu-cursor-flip.patch corrects the inverted virtio-gpu-gl
hardware cursor (QEMU issue 2315). Drop this patch and the custom binary
when the host distribution ships the fix and the stock VM cursor is
verified upright.
