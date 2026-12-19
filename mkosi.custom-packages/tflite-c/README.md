# tflite-c: TensorFlow Lite C library for the wake-word daemon

The wake word stays in 0.3 with this
library built from source, replacing the unlicensed prebuilt one.

## What and why

`appmage-wakeword-server` (`subsystems/web-runtime/wakeword-server/src/mww.rs`) opens
`/usr/lib/appmage/wakeword/libtensorflowlite_c.so` with `dlopen` and runs the microWakeWord
streaming models through the TFLite C API. Until 2026-12-16 that file was a prebuilt binary
copied from pymicro-wakeword (tphakala/tflite_c, TFLite 2.17.1, built with Debian clang 18): no
licence, no provenance. It was tracked in `mkosi.extra/` and is now gone; this recipe builds the
same library from pinned TensorFlow source.

This is not a pacman package: like the other AppMage native binaries, `scripts/build-os.sh`
builds it (through `scripts/build-tflite-c.sh`) and installs it into the build tree. There is no
`image-allowlist.json` entry because nothing enters `.runtime/custom-packages/`.

## Inputs (all pinned in `recipe.sh`)

| Input | Pin |
| --- | --- |
| TensorFlow 2.17.1 release tarball (`tensorflow/lite/c`, Apache-2.0) | sha256 `2d3cfb48…ea757700`, tag commit `3c92ac03` |
| Builder (`Dockerfile`) | `archlinux@sha256:a1f78e6a…` + Arch Linux Archive 2026-11-30 (cmake 4.5.1, glibc 2.44), the same base and snapshot as `appmage-shell-builder` |
| Dependencies fetched by TensorFlow's and XNNPACK's CMake | the commit (git) or archive sha256 (URL) their cmake files name; `recipe.sh` fails if any is at another commit or if an unlisted one appears |

Why 2.17.1 and not the newest TensorFlow (2.22.0, 2026-11-30): 2.17.1 is the version of the
old prebuilt, which the wake-word model and its 0.7 cutoff were evaluated with, and XNNPACK is
on as it was there. For this model the choice does not change outputs: 2.17.1 and 2.22.0, gcc
or clang, XNNPACK on or off all produce bit-identical outputs on the test audio. A version bump
is still a model-qualification step, not a silent build change.

Dependencies compiled into the library and their licences (texts installed beside it):

| Dependency | Licence |
| --- | --- |
| abseil-cpp | Apache-2.0 |
| cpuinfo | BSD-2-Clause |
| eigen | MPL-2.0 (its COPYING.* files installed) |
| farmhash | MIT |
| fft2d (Ooura FFT) | Ooura's permissive notice (readme.txt) |
| flatbuffers | Apache-2.0 |
| gemmlowp | Apache-2.0 |
| ml_dtypes | Apache-2.0 |
| neon2sse (headers for the NEON paths on x86) | BSD-2-Clause |
| protobuf (fetched by the CMake tree) | BSD-3-Clause |
| ruy | Apache-2.0 |
| XNNPACK | BSD-3-Clause |
| pthreadpool, FP16 (fetched by XNNPACK) | BSD-2-Clause, MIT |
| FXdiv, psimd (fetched by XNNPACK/FP16 as `master`; the commit check pins them) | MIT |

LiteRT (`google-ai-edge/LiteRT`, `tflite/c`, latest release v2.4.2 on 2026-12-11) is the
renamed home of this code. Its tree also needs TensorFlow as a git submodule; the TensorFlow
release tarball builds the same C API standalone from one pinned archive.

## Build configuration

Same delegate set as the old prebuilt (a Bazel build exporting the XNNPACK delegate API):
XNNPACK on. NNAPI (Android only), GPU and the external-delegate loader are off; the daemon must
never load further delegates. Resource variables stay on (the streaming models use
VarHandle/ReadVariable/AssignVariable). The compiler is the builder's gcc 16.2.1; clang 23 gave
identical outputs. `CMAKE_POLICY_VERSION_MINIMUM=3.5` (flag and environment, for the nested
XNNPACK dependency downloads) is needed because neon2sse/fft2d/psimd CMake files predate CMake 4.

## Build

```
just tflite-c            # = scripts/build-tflite-c.sh; prints .runtime/tflite-c/out/<key>/
```

Output: `libtensorflowlite_c.so` (stripped), `licenses/` and `provenance.json` (source,
dependency pins, flags, toolchain, builder image id, output sha256). `<key>` hashes `Dockerfile`
and `recipe.sh`, so an unchanged recipe reuses the last build; a cold build takes about
35 minutes at `-j3` on the dev laptop (`APPMAGE_TFLITE_JOBS`). The last build is also copied to
`.runtime/tflite-c/libtensorflowlite_c.so`, the path the wake-word tests load.

In the image: `/usr/lib/appmage/wakeword/libtensorflowlite_c.so` and
`/usr/share/licenses/appmage-tflite-c/` (licence texts and `provenance.json`). `just sync`
deploys the last build when it matches the recipe and warns otherwise; it never starts a cold
build.

## Verification (2026-12-16)

Output `d062b8eea016729bff33ee3e0fdc593d7a99ffc6e016d67b665918edaa28c4d1`, 7.1 MB stripped
(old prebuilt: 4.8 MB). Needs only libc, libm, libstdc++, libgcc_s.

1. ABI: the 14 C API functions `mww.rs` resolves with `dlsym` all exist (`nm -D
   --defined-only`). The CMake build exports unversioned `TfLite*` symbols; the old Bazel
   prebuilt exported 216 versioned (`VERS_1.0`) ones, the extra ones being opaque-delegate,
   NNAPI, telemetry and buffer APIs nothing here uses.
2. `cargo test` in `appmage-shell-builder` loads it from `.runtime/tflite-c/`: all 10 pass,
   including detections on the fixtures and `outputs_are_bit_exact_with_the_reference`, which
   compares every quantized model output over 874 invokes (both clips, a gain sweep, a chirp,
   noise) with `tests/fixtures/mww_reference_outputs.json`.
3. Against the old unlicensed prebuilt: the same detections (6 of 6 on the stress audio, 1 on
   the wake clip, 0 on the near miss), and the same count at cutoffs 0.65-0.80. Raw outputs
   differ in 22 of 874 invokes, by up to 20/255, and the 5-invoke smoothed score by up to 0.034.
   Two of the six stress detections were borderline with the old library (0.705 and 0.710);
   the new one detects them one invoke (30 ms) later at 0.805 and 0.841. Every source build
   tried (2.17.1/2.22.0, gcc/clang, XNNPACK on/off) gives the same values, and with the
   XNNPACK delegate forced the old and new libraries agree bit for bit, so the difference lies
   in how the old binary's built-in kernels were built (its recipe is unknown). Real-voice
   cutoff tuning is separate work.
4. `scripts/check-mkosi-extra-libs.py` (build-os.sh and sync) fails on any native library under
   `mkosi.extra/usr/lib` without a licence/provenance sidecar; it failed on the old prebuilt.

## Updating

Bump `TF_VERSION`/`TF_SHA256`/`TF_COMMIT`, run once, then copy the dependency commits the new
TensorFlow cmake modules name into `DEPS` (the build tells you which differ), rebuild, and rerun
the checks above. The bit-exact test must still pass; if a kernel change moves outputs, record
why before regenerating the reference.

## Removal

When the wake-word daemon no longer uses the TFLite C API (for example TFLite Micro compiled
into the daemon itself, the original plan), delete this directory, the build-os.sh and
sync steps and `scripts/build-tflite-c.sh`.
