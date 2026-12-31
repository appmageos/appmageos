//! Local-only Phonon. The request can select a registered voice, never a path.
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bounded_pcm_is_little_endian() {
        assert_eq!(pcm(&[-2., 0., 1.]), [1, 128, 0, 0, 255, 127]);
    }

    #[test]
    fn the_client_can_drop_unheard_audio() {
        let (tx, rx) = tokio::sync::mpsc::channel(1);
        drop(rx);
        let mut visited = 0;
        let frames = (0..10).map(|_| {
            visited += 1;
            Ok(vec![0.4])
        });
        forward(frames, tx);
        assert!(visited <= 1);
    }

    #[tokio::test]
    async fn first_chunk_precedes_end_and_errors_never_look_complete() {
        use tokio::io::AsyncReadExt;
        let (tx, rx) = tokio::sync::mpsc::channel(2);
        let (mut reader, writer) = tokio::io::duplex(1024);
        let job = tokio::spawn(stream_audio(writer, rx, 24000, 200));
        tx.send(Ok(vec![1, 2])).await.unwrap();
        let mut data = [0; 1024];
        let n = tokio::time::timeout(std::time::Duration::from_secs(1), reader.read(&mut data))
            .await
            .unwrap()
            .unwrap();
        assert!(data[..n].ends_with(b"2\r\n\x01\x02\r\n"));
        tx.send(Err(())).await.unwrap();
        drop(tx);
        let mut rest = Vec::new();
        reader.read_to_end(&mut rest).await.unwrap();
        assert!(!rest.ends_with(b"0\r\n\r\n"));
        assert!(job.await.unwrap().is_err());
    }
}

use super::{TtsRequest, respond_http};
use ptts::{
    checkpoint::{Checkpoint, ResolveOptions},
    preprocess::Lang,
    synth::{DeviceKind, Quant, SpeechOptions, Synth},
};
use std::{io, path::Path, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncWrite, AsyncWriteExt},
    sync::{Semaphore, mpsc},
};

type Frame = Result<Vec<u8>, ()>;
pub struct Voice {
    engine: Arc<Synth>,
    pub(super) slot: Arc<Semaphore>,
    cancel: tokio::sync::watch::Sender<()>,
    threads: usize,
}

pub fn pcm(samples: &[f32]) -> Vec<u8> {
    samples
        .iter()
        .flat_map(|s| ((s.clamp(-1., 1.) * 32767.) as i16).to_le_bytes())
        .collect()
}

impl Voice {
    pub fn load(dir: &str, threads: usize) -> Result<Self, String> {
        let model = Checkpoint::resolve(
            dir,
            ResolveOptions {
                quant: Quant::Q4k,
                weights: Some("model.q4k.gguf"),
            },
        )
        .map_err(|e| e.to_string())?;
        let mut engine = model
            .builder(Lang::En)
            .device(DeviceKind::Cpu)
            .inline_decode(true)
            .build()
            .map_err(|e| e.to_string())?;
        // Only known catalogue files under the verified checkpoint may be selected.
        for name in [
            "alfie",
            "bryony",
            "delia",
            "easton",
            "edwin",
            "elodie-rose",
            "everly",
            "freya",
            "hadley",
            "harper",
            "hugh",
            "imogen",
            "juniper",
            "lottie",
            "maeve",
            "micah",
            "miles",
            "pippa",
            "preston",
            "russell",
            "spencer",
            "teddy",
            "toby",
            "trevor",
            "zoey",
        ] {
            let path = Path::new(dir).join(format!("{name}.safetensors"));
            if path.is_file() {
                engine
                    .add_voice_file(name, &path)
                    .map_err(|e| e.to_string())?;
            }
        }
        if !engine.voices().iter().any(|v| v == "zoey") {
            return Err("missing default voice".into());
        }
        Ok(Self {
            engine: Arc::new(engine),
            slot: Arc::new(Semaphore::new(1)),
            cancel: tokio::sync::watch::channel(()).0,
            threads,
        })
    }

    pub fn measure(&self, start: std::time::Instant) -> Result<(usize, Option<u128>), ()> {
        let opts = SpeechOptions {
            voice: Some("zoey".into()),
            temperature: Some(0.),
            ..Default::default()
        };
        let stream = self
            .engine
            .stream_with("You can ask a question or open an application.", &opts)
            .map_err(|_| ())?;
        let mut total = 0;
        let mut first = None;
        for frame in stream {
            total += frame.map_err(|_| ())?.len();
            if total > 0 && first.is_none() {
                first = Some(start.elapsed().as_millis());
            }
        }
        if total == 0 {
            return Err(());
        }
        Ok((total * 1000 / self.engine.sample_rate() as usize, first))
    }

    pub async fn handle(&self, mut stream: super::Connection, req: TtsRequest) {
        let name = req
            .voice
            .as_deref()
            .filter(|v| !v.is_empty() && *v != "default")
            .unwrap_or("zoey");
        if !self.engine.voices().iter().any(|v| v == name) || req.speed.is_some_and(|v| v != 1.) {
            return respond_http(
                stream,
                400,
                "application/json",
                br#"{"error":"invalid_voice_or_speed"}"#,
            )
            .await;
        }
        if req.warmup {
            // Never displace real playback or queue a warm-up behind it.
            let mut stop = self.cancel.subscribe();
            let Ok(mut frames) = self.start(req).await else {
                return respond_http(stream, 503, "text/plain", b"busy").await;
            };
            let mut byte = [0u8; 1];
            let ready = tokio::select! {
                biased;
                _ = stop.changed() => false,
                _ = tokio::io::AsyncReadExt::read(&mut stream, &mut byte) => return,
                frame = tokio::time::timeout(Duration::from_secs(2), frames.recv()) =>
                    matches!(frame, Ok(Some(Ok(_)))),
            };
            drop(frames);
            return respond_http(stream, if ready { 200 } else { 503 }, "text/plain", b"").await;
        }
        self.cancel.send_replace(());
        let mut stop = self.cancel.subscribe();
        tokio::select! {
            biased;
            _=stop.changed()=>(),
            _=tokio::time::timeout(Duration::from_secs(120),self.speak(stream,req))=>(),
        }
    }

    async fn start(&self, req: TtsRequest) -> Result<mpsc::Receiver<Frame>, u16> {
        let name = req
            .voice
            .filter(|v| !v.is_empty() && v != "default")
            .unwrap_or_else(|| "zoey".into());
        let permit = if req.warmup {
            self.slot.clone().try_acquire_owned().map_err(|_| 503u16)?
        } else {
            tokio::time::timeout(Duration::from_secs(5), self.slot.clone().acquire_owned())
                .await
                .map_err(|_| 503u16)?
                .map_err(|_| 503u16)?
        };
        let (tx, rx) = mpsc::channel(4);
        let engine = self.engine.clone();
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let _scratch = super::ReleaseScratch;
            let opts = SpeechOptions {
                voice: Some(name),
                temperature: Some(0.),
                ..Default::default()
            };
            if tx.is_closed() {
                return;
            }
            let text = if req.warmup {
                "Ready to help."
            } else {
                &req.text
            };
            match engine.stream_with(text, &opts) {
                Ok(stream) if req.warmup => {
                    if !tx.is_closed() {
                        forward(stream.take(1).map(|r| r.map_err(|_| ())), tx);
                    }
                }
                Ok(stream) => forward(stream.map(|r| r.map_err(|_| ())), tx),
                Err(_) => {
                    let _ = tx.blocking_send(Err(()));
                }
            }
        });
        Ok(rx)
    }

    async fn speak(&self, stream: super::Connection, req: TtsRequest) {
        let stream_requested = req.stream;
        let buffer = if self.threads == 1 && req.busy {
            450
        } else {
            200
        };
        let rate = self.engine.sample_rate();
        let mut rx = match self.start(req).await {
            Ok(r) => r,
            Err(code) => {
                return respond_http(
                    stream,
                    code,
                    "application/json",
                    br#"{"error":"voice request unavailable"}"#,
                )
                .await;
            }
        };
        if stream_requested {
            let _ = stream_audio(stream, rx, rate, buffer).await;
            return;
        }
        let mut bytes = Vec::new();
        while let Some(frame) = rx.recv().await {
            match frame {
                Ok(chunk) if bytes.len() + chunk.len() <= rate as usize * 2 * 120 => {
                    bytes.extend(chunk)
                }
                _ => {
                    return respond_http(
                        stream,
                        500,
                        "application/json",
                        br#"{"error":"generation failed"}"#,
                    )
                    .await;
                }
            }
        }
        if bytes.is_empty() {
            return respond_http(
                stream,
                500,
                "application/json",
                br#"{"error":"empty audio"}"#,
            )
            .await;
        }
        respond_http(
            stream,
            200,
            "audio/wav",
            &super::wav_from_pcm(bytes, rate as i32),
        )
        .await;
    }
}

fn forward(frames: impl Iterator<Item = Result<Vec<f32>, ()>>, tx: mpsc::Sender<Frame>) {
    for frame in frames {
        let bytes = frame.map(|v| pcm(&v));
        let failed = bytes.is_err();
        if tx.blocking_send(bytes).is_err() || failed {
            break;
        }
    }
}

async fn stream_audio<W: AsyncWrite + Unpin>(
    mut out: W,
    mut rx: mpsc::Receiver<Frame>,
    rate: u32,
    buffer: u32,
) -> io::Result<()> {
    let mut started = false;
    while let Some(frame) = tokio::time::timeout(Duration::from_secs(15), rx.recv()).await? {
        let bytes = match frame {
            Ok(v) if v.is_empty() => continue,
            Ok(v) => v,
            Err(_) if started => return Err(io::Error::other("synthesis failed")),
            Err(_) => break,
        };
        let write = async {
            if !started {
                let headers = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: audio/pcm;rate={rate};channels=1;format=s16le\r\nTransfer-Encoding: chunked\r\nX-Start-Buffer-Ms: {buffer}\r\nConnection: close\r\n\r\n"
                );
                out.write_all(headers.as_bytes()).await?;
                started = true;
            }
            out.write_all(format!("{:x}\r\n", bytes.len()).as_bytes())
                .await?;
            out.write_all(&bytes).await?;
            out.write_all(b"\r\n").await
        };
        tokio::time::timeout(Duration::from_secs(5), write).await??;
    }
    if !started {
        out.write_all(
            b"HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        )
        .await?;
        return Err(io::Error::other("synthesis failed"));
    }
    out.write_all(b"0\r\n\r\n").await
}
