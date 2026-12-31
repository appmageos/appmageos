#!/usr/bin/env bash
# Offline, inside appmage-shell-builder. Compile only the C API reachable from
# the Rust recognizer. Upstream CMake also builds synthesis and test programs.
set -euo pipefail
cd "$1/core"
out=$(realpath "$2")
ort="third-party/onnxruntime/lib/linux/$(uname -m)/libonnxruntime.so.1"
case $(uname -m) in
  x86_64) sum=13ab8084954fa4a47c777880180b90810d6020f021441395712b48a75b74c68b ;;
  aarch64) sum=ab8c4363e06ac80b3d1279ea55ebea44e906c5b131ba783ff684a067540c0e94 ;;
  *) exit 1 ;;
esac
echo "$sum  $ort" | sha256sum -c -
cp "$ort" "$out/"
# Sessions own the read-only mapping until after ReleaseSession. The split
# frontend explicitly copies its outputs before unmapping the temporary graph.
sed '/"session.use_ort_model_bytes_directly", "1"));/a\
  LOG_ORT_ERROR(ort_api, ort_api->AddSessionConfigEntry(session_options, "session.use_ort_model_bytes_for_initializers", "1"));\
  LOG_ORT_ERROR(ort_api, ort_api->AddSessionConfigEntry(session_options, "session.intra_op.allow_spinning", "0"));\
  LOG_ORT_ERROR(ort_api, ort_api->AddSessionConfigEntry(session_options, "session.inter_op.allow_spinning", "0"));' \
  ort-utils/ort-utils.cpp >/tmp/ort-utils.cpp
for key in session.use_ort_model_bytes_for_initializers session.intra_op.allow_spinning session.inter_op.allow_spinning; do
  grep -Fq "AddSessionConfigEntry(session_options, \"$key\"" /tmp/ort-utils.cpp || exit 1
done
# Retain the forced sequential mode and limit the intra-op pool to 1 or 2.
sed -i 's/SetIntraOpNumThreads(session_options, 1)/SetIntraOpNumThreads(session_options, std::strcmp(flag,"2")==0 ? 2 : 1)/' /tmp/ort-utils.cpp
grep -Fq 'std::strcmp(flag,"2")==0 ? 2 : 1' /tmp/ort-utils.cpp || exit 1
cat >/tmp/listen.map <<'MAP'
{ global: moonshine_get_version; moonshine_load_transcriber_from_files;
moonshine_free_transcriber; moonshine_transcriber_set_keyterms;
moonshine_create_stream; moonshine_start_stream; moonshine_stop_stream;
moonshine_free_stream; moonshine_transcribe_add_audio_to_stream;
moonshine_transcribe_stream; local: *; };
MAP
flags=(
  -O2 -fPIC -DNDEBUG -ffunction-sections -fdata-sections -I. -Imoonshine-utils -Iort-utils
  -Ibin-tokenizer -Imoonshine-tts/src -Ithird-party -Ithird-party/onnxruntime/include
  -Ithird-party/utf-8 -Ithird-party/utf8proc -Ithird-party/kissfft -Icpp-annote/src
  -DEIGEN_MPL2_ONLY=1 -DMOONSHINE_C_API_MOONSHINE_TTS=0
)
# No speaker profiles. Fail closed if that option ever reaches this build.
sed -e 's/this->speaker_diarizer = new SpeakerDiarizer(diarizer_options);/throw std::invalid_argument("speaker identification unavailable");/' \
    -e '/delete this->speaker_diarizer;/d' \
    -e 's/this->speaker_diarizer != nullptr/false/g' transcriber.cpp >/tmp/transcriber.cpp
grep -Fq 'throw std::invalid_argument("speaker identification unavailable")' /tmp/transcriber.cpp || exit 1
grep -Fq 'if (false && stream->diarizer_stream_id >= 0)' /tmp/transcriber.cpp || exit 1
if grep -Eq 'delete this->speaker_diarizer|this->speaker_diarizer != nullptr|new SpeakerDiarizer' /tmp/transcriber.cpp; then
  echo "Failed to remove speaker identification" >&2
  exit 1
fi
sources=(
  moonshine-c-api.cpp moonshine-model.cpp moonshine-streaming-model.cpp /tmp/transcriber.cpp
  speech-clip.cpp resampler.cpp voice-activity-detector.cpp silero-vad.cpp cosine-distance.cpp
  context-{biaser,extractor}.cpp spelling-{fusion,fusion-data,model}.cpp word-alignment.cpp
  bin-tokenizer/bin-tokenizer.cpp /tmp/ort-utils.cpp
  ort-utils/{ort-utils-ep,moonshine-ort-allocator,moonshine-tensor,moonshine-tensor-view}.cpp
  moonshine-utils/{debug-utils,file-utils,file-information,string-utils}.cpp
)
objects=()
for src in "${sources[@]}"; do
  obj=/tmp/$(basename "$src").o
  g++ -std=c++20 "${flags[@]}" -c "$src" -o "$obj"
  objects+=("$obj")
done
g++ -shared -Wl,-z,defs,-z,relro,-z,now,--gc-sections,--version-script=/tmp/listen.map,-rpath,'$ORIGIN' -s "${objects[@]}" "$ort" -o "$out/libmoonshine.so"
