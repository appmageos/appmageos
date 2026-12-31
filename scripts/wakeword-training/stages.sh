#!/bin/bash
# The training itself, run inside the container without network: /data (downloads), /work (output),
# /recipe (this folder). Each finished stage leaves a stamp in /work/done, so a re-run continues.
set -euo pipefail
R=/recipe D=/data W=/work
J="${JOBS:-3}"
export OMP_NUM_THREADS=1 TF_CPP_MIN_LOG_LEVEL=2
mkdir -p $W/done $W/features
stage() { [ -e "$W/done/$1" ]; }
ok() { touch "$W/done/$1"; echo "== $1 done $(date -u +%H:%M)"; }

stage positive || { python3 $R/gen.py $D/piper/en-us-libritts-high.pt $R/phrases/positive.txt "${POSITIVES:-48000}" $W/clips/positive --workers $J; ok positive; }
stage confusable || { python3 $R/gen.py $D/piper/en-us-libritts-high.pt $R/phrases/confusable.txt "${CONFUSABLES:-24000}" $W/clips/confusable --workers $J --seed 2; ok confusable; }
stage musan || { python3 -c 'import sys,tarfile; tarfile.open("/data/musan.tar.gz").extractall("/data", filter="data")'; rm $D/musan.tar.gz; ok musan; }
stage prepare || { python3 $R/prepare.py $D $W; ok prepare; }
stage rirs || { python3 $R/gen_rirs.py $W/rirs 400; ok rirs; }
stage piper || {
    python3 $R/gen_piper.py $D/voices $R/phrases/positive.txt "${PIPER_POSITIVES:-9000}" $W/clips/positive --seed 3
    python3 $R/gen_piper.py $D/voices $R/phrases/confusable.txt "${PIPER_CONFUSABLES:-7000}" $W/clips/confusable --seed 4
    ok piper
}
aug() { python3 $R/features_clips.py $W/clips/$1 $W/features/$1 --rirs $W/rirs --noise $W/noise_aug --workers $J --train-reps $2 --slides 4; }
stage f_positive || { rm -rf $W/features/positive; aug positive 2; ok f_positive; }
stage f_confusable || { rm -rf $W/features/confusable; aug confusable 1; ok f_confusable; }
long() { # <kind> <out> <sources...>: a finished set is kept
    [ -e "$2.done" ] && return
    rm -rf "$2"
    python3 $R/features_long.py "$@"
    touch "$2.done"
}
stage f_long || {
    long parquet $W/features/speech/training/librispeech_mmap $D/librispeech/train_clean_*.parquet $D/librispeech/train_other_*.parquet
    long wavdir $W/features/speech/training/musan_mmap $W/musan/train/speech
    long parquet $W/features/speech/validation_ambient/dev_mmap $D/librispeech/dev_00.parquet --concat-seconds 600
    long parquet $W/features/speech/testing_ambient/dev_mmap $D/librispeech/dev_00.parquet --concat-seconds 600
    long wavdir $W/features/no_speech/training/musan_mmap $W/musan/train/nospeech
    long wavdir $W/features/no_speech/validation_ambient/musan_mmap $W/musan/train/nospeech --max-hours 2 --concat-seconds 600
    ok f_long
}
train() { # <name>: trains on whatever features exist and leaves <name>.tflite
    python3 $R/check_features.py $W/features   # stops here, not hours later, on an unusable set
    rm -rf $W/model-$1
    python3 $R/config.py $W/training-$1.yaml $W $W/model-$1
    env -u OMP_NUM_THREADS python3 -m microwakeword.model_train_eval --training_config=$W/training-$1.yaml --train 1 --restore_checkpoint 1 \
        --test_tf_nonstreaming 0 --test_tflite_nonstreaming 0 --test_tflite_nonstreaming_quantized 0 \
        --test_tflite_streaming 0 --test_tflite_streaming_quantized 1 --use_weights best_weights \
        mixednet --pointwise_filters "64,64,64,64" --repeat_in_block "1, 1, 1, 1" \
        --mixconv_kernel_sizes '[5], [7,11], [9,15], [23]' --residual_connection "0,0,0,0" \
        --first_conv_filters 32 --first_conv_kernel_size 5 --stride 3
    cp $W/model-$1/tflite_stream_state_internal_quant/stream_state_internal_quant.tflite $W/$1.tflite
}
stage train1 || { rm -rf $W/features/hard; train round1; ok train1; }
# Round two: what still wakes the first model in speech outside the evaluation becomes a negative.
stage mine || {
    rm -rf $W/clips/hard
    python3 $R/mine.py $W/round1.tflite $W/clips/hard $D/mine/*.parquet $D/librispeech/train_*.parquet \
        $W/musan/train/speech/*.wav $W/musan/train/nospeech/*.wav --workers $J
    ok mine
}
stage f_hard || { rm -rf $W/features/hard; aug hard 4; ok f_hard; }
stage train2 || { train round2; cp $W/round2.tflite $W/hey_appmage.tflite; ok train2; }
stage evalsets || {
    mkdir -p $W/kokoro
    python3 -c 'import tarfile; tarfile.open("/data/kokoro.tar.bz2").extractall("/work/kokoro", filter="data")'
    python3 $R/evalsets.py $W/evalsets --voices $D/eval-voices --generator $D/piper/en-us-libritts-high.pt \
        --kokoro $W/kokoro/kokoro-int8-en-v0_19 --noisy-from $W/babble-held.wav
    ok evalsets
}
evaluate() { # <name> <model>
    mkdir -p $W/results
    python3 $R/score.py clips $2 $W/evalsets/* --out $W/results/$1.clips.json --workers $J
    python3 $R/score.py long $2 $W/fa/speech.wav $W/fa/music.wav $W/fa/tv.wav --out $W/results/$1.fa.json --workers $J
    python3 $R/report.py $W/results/$1.clips.json $W/results/$1.fa.json | tee $W/results/$1.txt
}
evaluate new $W/hey_appmage.tflite
evaluate round1 $W/round1.tflite
[ ! -e $W/old.tflite ] || evaluate old $W/old.tflite
