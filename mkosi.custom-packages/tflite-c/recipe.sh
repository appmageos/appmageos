#!/usr/bin/env bash
# TensorFlow Lite C library (libtensorflowlite_c.so) for the wake-word daemon, built from
# pinned TensorFlow source. Runs INSIDE the appmage-tflite-builder container
# (Dockerfile next to this file); scripts/build-tflite-c.sh is the only caller.
#
#   recipe.sh <tensorflow-source-tarball> <work-dir> <out-dir> <jobs>
#
# Every input is pinned here: the TensorFlow release tarball by sha256, and each dependency
# CMake fetches by the git commit (or archive sha256) TensorFlow's own cmake modules name.
# A fetched dependency at any other commit fails the build. Output: the stripped library, its
# licence texts (TensorFlow plus every dependency compiled into it) and provenance.json.
set -euo pipefail

TF_VERSION=2.17.1
TF_URL="https://github.com/tensorflow/tensorflow/archive/refs/tags/v${TF_VERSION}.tar.gz"
TF_SHA256=2d3cfb48510f92f3a52fb05b820481c6f066a342a9f5296fe26d72c4ea757700
TF_COMMIT=3c92ac03cab816044f7b18a86eb86aa01a294d95

# name|kind|pin|licence|upstream. kind=git: pin is the commit; kind=url: pin is the archive
# sha256 named by TensorFlow's cmake module (CMake's URL_HASH verifies the download); kind=xurl:
# the same for an archive XNNPACK's own CMake downloads into <build>/<name>-source.
DEPS=(
  "abseil-cpp|git|fb3621f4f897824c0dbe0615fa94543df6192f30|Apache-2.0|https://github.com/abseil/abseil-cpp"
  "cpuinfo|git|ef634603954d88d2643d5809011288b890ac126e|BSD-2-Clause|https://github.com/pytorch/cpuinfo"
  "eigen|git|c1d637433e3b3f9012b226c2c9125c494b470ae6|MPL-2.0|https://gitlab.com/libeigen/eigen"
  "farmhash|git|0d859a811870d10f53a594927d0d0b97573ad06d|MIT|https://github.com/google/farmhash"
  "fft2d|url|5f4dabc2ae21e1f537425d58a49cdca1c49ea11db0d6271e2a4b27e9697548eb|Ooura-FFT (permissive)|https://github.com/petewarden/OouraFFT v1.0"
  "flatbuffers|git|e6463926479bd6b330cbcf673f7e917803fd5831|Apache-2.0|https://github.com/google/flatbuffers"
  "gemmlowp|git|16e8662c34917be0065110bfcd9cc27d30f52fdf|Apache-2.0|https://github.com/google/gemmlowp"
  "ml_dtypes|git|24084d9ed2c3d45bf83b7a9bff833aa185bf9172|Apache-2.0|https://github.com/jax-ml/ml_dtypes"
  "neon2sse|url|019fbc7ec25860070a1d90e12686fc160cfb33e22aa063c80f52b363f1361e9d|BSD-2-Clause|https://github.com/intel/ARM_NEON_2_x86_SSE"
  "protobuf|git|90b73ac3f0b10320315c2ca0d03a5a9b095d2f66|BSD-3-Clause|https://github.com/protocolbuffers/protobuf"
  "ruy|git|3286a34cc8de6149ac6844107dfdffac91531e72|Apache-2.0|https://github.com/google/ruy"
  "xnnpack|git|bfea23551ac47c9d71b82120b299ff6173fc9097|BSD-3-Clause|https://github.com/google/XNNPACK"
  # FXdiv and psimd are requested as `master` by XNNPACK/FP16; the commit check pins them
  # (neither has changed upstream since 2020).
  "FXdiv-source|git|63058eff77e11aa15bf531df5dd34395ec3017c8|MIT|https://github.com/Maratyszcza/FXdiv"
  "psimd-source|git|072586a71b55b7f8c584153d223e95687148a900|MIT|https://github.com/Maratyszcza/psimd"
  "FP16-source|xurl|e66e65515fa09927b348d3d584c68be4215cfe664100d01c9dbc7655a5716d70|MIT|https://github.com/Maratyszcza/FP16 0a92994d"
  "pthreadpool-source|xurl|a4cf06de57bfdf8d7b537c61f1c3071bce74e57524fe053e0bbd2332feca7f95|BSD-2-Clause|https://github.com/Maratyszcza/pthreadpool 4fe0e1e1"
)

# Same delegate set as the old prebuilt (a Bazel build that applied the XNNPACK delegate by
# default; its exports include TfLiteXNNPackDelegateCreate), so model outputs match it.
# NNAPI (Android only), GPU and the external-delegate loader are off: the daemon must never
# dlopen further delegates. Resource variables stay on (the streaming models use
# VarHandle/ReadVariable/AssignVariable).
CMAKE_FLAGS=(
  -G Ninja
  -DCMAKE_BUILD_TYPE=Release
  -DCMAKE_POLICY_VERSION_MINIMUM=3.5
  -DFETCHCONTENT_QUIET=ON
  -DTFLITE_ENABLE_XNNPACK=ON
  -DTFLITE_ENABLE_NNAPI=OFF
  -DTFLITE_ENABLE_GPU=OFF
  -DTFLITE_ENABLE_EXTERNAL_DELEGATE=OFF
  -DTFLITE_ENABLE_RESOURCE=ON
  -DTFLITE_ENABLE_MMAP=ON
  "-DCMAKE_C_FLAGS=-ffile-prefix-map=/work=."
  "-DCMAKE_CXX_FLAGS=-ffile-prefix-map=/work=."
  "-DCMAKE_SHARED_LINKER_FLAGS=-Wl,-z,relro,-z,now"
)

# Nested CMake runs (XNNPACK's dependency downloads) read the policy floor from the environment.
export CMAKE_POLICY_VERSION_MINIMUM=3.5

tarball=$1 work=$2 out=$3 jobs=${4:-4}
die() { echo "tflite-c: $*" >&2; exit 1; }

echo "$TF_SHA256  $tarball" | sha256sum -c --quiet - || die "source tarball digest mismatch"
rm -rf "$work" "$out"
mkdir -p "$work" "$out/licenses"
tar -xzf "$tarball" -C "$work"
src="$work/tensorflow-$TF_VERSION"
build="$work/build"
[[ -f "$src/tensorflow/lite/c/CMakeLists.txt" ]] || die "no tensorflow/lite/c in the tarball"

cmake -S "$src/tensorflow/lite/c" -B "$build" -DTENSORFLOW_SOURCE_DIR="$src" "${CMAKE_FLAGS[@]}"

# Verify every fetched dependency against the pins above, and that nothing else was fetched.
modules="$src/tensorflow/lite/tools/cmake/modules"
fetched=$( { (cd "$build/_deps" && ls -d *-subbuild | sed 's/-subbuild$//'); (cd "$build" && ls -d *-source); } | sort)
pinned=$(printf '%s\n' "${DEPS[@]}" | cut -d'|' -f1 | sort)
[[ "$fetched" == "$pinned" ]] || die "fetched dependencies differ from the pins: $(diff <(echo "$pinned") <(echo "$fetched") | tr '\n' ' ')"
for dep in "${DEPS[@]}"; do
  IFS='|' read -r name kind pin _ _ <<<"$dep"
  case "$kind" in
    git) got=$(git -C "$build/$name" rev-parse HEAD) ;;
    url) grep -q "SHA256=$pin" "$modules/$name.cmake" && got=$pin || got="(module changed)" ;;
    xurl) grep -q "SHA256=$pin" "$build/${name%-source}-download/CMakeLists.txt" && got=$pin || got="(download changed)" ;;
  esac
  [[ "$got" == "$pin" ]] || die "$name is at $got, pinned $pin"
done

cmake --build "$build" --target tensorflowlite_c -j "$jobs"
lib="$build/libtensorflowlite_c.so"
[[ -f "$lib" ]] || die "no $lib"
strip --strip-unneeded -o "$out/libtensorflowlite_c.so" "$lib"

# Licence texts: TensorFlow's, then every dependency's own files.
cp "$src/LICENSE" "$out/licenses/tensorflow-LICENSE"
for dep in "${DEPS[@]}"; do
  IFS='|' read -r name _ _ _ _ <<<"$dep"
  found=0
  # Every LICENSE*/COPYING* file; Ooura's FFT (fft2d) states its terms only in readme.txt.
  for f in "$build/$name"/LICENSE* "$build/$name"/COPYING* $([[ $name == fft2d ]] && echo "$build/$name/readme.txt"); do
    [[ -f "$f" ]] || continue
    cp "$f" "$out/licenses/${name%-source}-${f##*/}"
    found=1
  done
  (( found )) || die "no licence file found for $name"
done

{
  printf '{\n  "component": "libtensorflowlite_c.so",\n'
  printf '  "source": {"name": "tensorflow", "version": "%s", "url": "%s", "sha256": "%s", "commit": "%s", "license": "Apache-2.0", "subdir": "tensorflow/lite/c"},\n' \
    "$TF_VERSION" "$TF_URL" "$TF_SHA256" "$TF_COMMIT"
  printf '  "dependencies": [\n'
  n=${#DEPS[@]} i=0
  for dep in "${DEPS[@]}"; do
    IFS='|' read -r name kind pin licence upstream <<<"$dep"
    i=$((i + 1))
    printf '    {"name": "%s", "%s": "%s", "license": "%s", "upstream": "%s"}%s\n' \
      "${name%-source}" "$([[ $kind == git ]] && echo commit || echo sha256)" "$pin" "$licence" "$upstream" "$([[ $i -lt $n ]] && echo ,)"
  done
  printf '  ],\n'
  printf '  "cmake_flags": "%s",\n' "${CMAKE_FLAGS[*]//\"/}"
  printf '  "toolchain": {"cc": "%s", "cmake": "%s", "glibc": "%s"},\n' \
    "$(gcc --version | head -1)" "$(cmake --version | head -1)" "$(ldd --version | head -1)"
  printf '  "builder_image": "%s",\n' "${APPMAGE_TFLITE_BUILDER:-unknown}"
  printf '  "recipe_sha256": "%s",\n' "${APPMAGE_TFLITE_RECIPE_KEY:-unknown}"
  printf '  "sha256": "%s"\n}\n' "$(sha256sum "$out/libtensorflowlite_c.so" | cut -d' ' -f1)"
} >"$out/provenance.json"
python3 -c 'import json,sys; json.load(open(sys.argv[1]))' "$out/provenance.json"
echo "tflite-c: built $(du -h "$out/libtensorflowlite_c.so" | cut -f1) $(sha256sum "$out/libtensorflowlite_c.so" | cut -d' ' -f1)"
