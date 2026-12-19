# AppMageOS streaming wake-word model

This directory contains the quantized encoder and joiner, decoder, tokens, and
SentencePiece vocabulary from
`sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01`.

- Upstream: https://github.com/k2-fsa/sherpa-onnx/releases/tag/kws-models
- Training corpus: GigaSpeech XL
- Architecture: streaming Zipformer transducer, approximately 3.3 million parameters
- License: Apache License 2.0

`keywords.txt` is an AppMageOS default grammar. At runtime the detector creates
the effective grammar from the user's validated phrase settings and keeps the
stable trigger IDs separate from mutable Assistant and Avatar display names.
