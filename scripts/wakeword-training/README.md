# Training "Hey AppMage"

One command, from public downloads to a measured model:

```bash
scripts/wakeword-training/run.sh /path/to/big/folder [current-model.tflite]
```

It needs Docker, about 60 GB and most of a day on three processors. Every stage leaves a stamp in
`<folder>/work/done`, so a second run continues. The result is `work/hey_appmage.tflite` with its
tables in `work/results/`; the current model, if given, is measured the same way beside it.
After the downloads the container has no network and no home folder (the generator checkpoint is a
pickle). `requirements.lock`, the base image digest, the two source archives (`Dockerfile`) and every
download (`sources.tsv`, `eval-voices.tsv`) are pinned.

## What the model is trained on

Only material whose licence permits commercial use and redistribution of the result. The
trained model is GPL-3.0-only, like the rest of AppMageOS; this folder is how it is made.

| Input | Used for | Licence |
|---|---|---|
| Piper `en-us-libritts-high` generator, trained from scratch on LibriTTS | wake phrase and confusable phrases, random speaker mixes | CC BY 4.0 |
| Piper voices of `gen_piper.py`: trained from scratch, or fine-tuned from `hifi_tts_92` or `kristin` | a second family of the same | CC BY 4.0, CC0, public domain, CMU ARCTIC (seven speakers) |
| LibriSpeech `train-clean-100`, parts of `train-other-500` | speech that is not the wake word | CC BY 4.0 |
| MUSAN noise, music and speech, filtered per file by `prepare.py` | rooms, music, talk | public domain, CC BY |
| Room impulse responses made by `gen_rirs.py` (pyroomacoustics) | echo | made here |
| microWakeWord (training code) | | Apache-2.0 |

Left out: every voice descending from the research-only `lessac` or non-commercial `ryan`
recordings, MUSAN files under share-alike, no-derivatives or unstated terms, recordings from paid
speech services, and ready-made feature sets whose sources are not all stated.

## What it is measured on

Nothing here is trained on. Kokoro (a whole voice family), espeak-ng, LibriTTS speakers that are
never drawn, Piper voices not used for training, Indian-accented VCTK speakers, each clean and again
in a synthetic room with competing speech; and hours of LibriSpeech test audio, held-out MUSAN music
and a "television" mix of held-out talk over music. `score.py` runs a model as the daemon does; its
outputs for the current model match the daemon's library (`score.py reference`).

All clips are synthetic voices. Real people and real rooms are not covered by these numbers.

## Rounds

Round one is trained on the clips and sounds above. `mine.py` then runs it over speech that is not
part of the evaluation, keeps every moment that wakes it, and round two trains with those as
negatives.

## The shipped model (2026-12-28)

`hey_appmage.tflite`, sha256 `dcce258c03214407e6d340cedf00adc1cd0d131c13a72ad5e476b1ec56a69031`: round two, 48,000 + 9,000 wake phrase clips and
24,000 + 7,000 confusable clips before augmentation, 40,000 training steps a round.

Measured with recordings, not yet with many people. False wakes are counted over 25.6 hours of
held-out speech, music and talk over music without a break. "Heard" is the share of 674 held-out
wake phrases, clean and with competing talk (the espeak-ng set is left out: its voices are robotic).

| False wakes per 10 h | Cutoff | Heard clean | Heard noisy | Similar phrases that wake | Old model, same hours |
|---|---|---|---|---|---|
| 0.5 | 0.86 | 91.8 % | 78.2 % | 0.1 % | not reached up to 0.99 |
| 1 | 0.84 | 92.9 % | 79.4 % | 0.1 % | 82.0 / 63.4 % at 0.99 |
| **2** | **0.76** | **95.3 %** | **84.0 %** | **0.2 %** | 88.1 / 71.1 % at 0.97 |
| 3 | 0.72 | 96.4 % | 85.8 % | 0.6 % | 91.7 / 76.1 % at 0.94 |

The model ships with cutoff 0.76. 0.84 is the stricter value: half the false wakes, for a few
points of hearing. The model it replaces, at its cutoff of 0.7, heard 96.9 / 85.8 % and woke 16.8
times per 10 h. Indian-accented English at 0.76: 98.3 % clean, 90.0 % noisy (synthetic voices).

Also tried and not kept, at one false wake per 10 h: a wider network (84.4 / 79.7 %) and twice the
training steps (84.3 / 78.0 %). The run that made the model was split over several sessions of a
16-processor machine; the one-command run has not been repeated from end to end.

