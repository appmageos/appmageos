# Licences of the speech programs

`appmage-local-speech-server` and `appmage-wakeword-server` are part of AppMageOS (GPL-3.0-only). The libraries
listed in `provenance.json` are built into them, each under the licence named there. The licence texts are in this
folder. `Apache-2.0.txt` holds for every part listed with that licence.

eSpeak NG is licensed under the GNU General Public License, version 3 or later (`GPL-3.0.txt`).

## Source code

- `provenance.json` names the exact source of every part: the address it can be downloaded from, and the SHA-256 of
  that file.
- The source of the two programs is in the AppMageOS repository, in `subsystems/web-runtime/local-speech-server` and
  `subsystems/web-runtime/wakeword-server`.
- How to get the sources of a release from us: https://os.appmage.online/source

`/usr/share/appmage/models/silero-vad/silero_vad.onnx` is the Silero VAD model (`silero-vad-MIT.txt`).
