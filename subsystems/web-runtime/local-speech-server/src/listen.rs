use super::{Connection, SttEvent, moonshine::Model, pcm16le_to_f32};
use futures_util::{SinkExt, StreamExt};
use std::{
    collections::HashSet,
    ffi::CString,
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::sync::{Semaphore, mpsc};
use tokio_tungstenite::tungstenite::Message;

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Bias {
    keyterms: Vec<String>,
}

fn terms(text: &str) -> Result<CString, ()> {
    if text.len() > 8192 {
        return Err(());
    }
    let b: Bias = serde_json::from_str(text).map_err(|_| ())?;
    if b.keyterms.len() > 100 {
        return Err(());
    }
    // Commas are native delimiters. Never let an unsuitable term change
    // the list structure or make unrelated microphone audio unusable.
    let words = b
        .keyterms
        .iter()
        .map(|s| s.trim())
        .filter(|s| {
            s.chars().any(char::is_alphanumeric)
                && s.chars()
                    .all(|c| c.is_alphanumeric() || " -'.+&/".contains(c))
        })
        .collect::<Vec<_>>()
        .join(",");
    if words.len() > 4096 {
        return Err(());
    }
    CString::new(words).map_err(|_| ())
}

#[derive(Default)]
struct Lines {
    active: Option<u64>,
    done: HashSet<u64>,
}
impl Lines {
    // Native IDs change after replay. Continue the partial already on screen.
    fn after_replay(
        &mut self,
        lines: Vec<(u64, String, bool)>,
        replayed: &mut bool,
    ) -> Vec<SttEvent> {
        if *replayed && let Some(first) = lines.first() {
            if self.active.is_some() {
                self.active = Some(first.0);
            }
            *replayed = false;
        }
        self.update(lines)
    }

    fn update(&mut self, lines: Vec<(u64, String, bool)>) -> Vec<SttEvent> {
        let mut events = Vec::new();
        for (id, text, is_final) in lines {
            if self.done.contains(&id) {
                continue;
            }
            if self.active != Some(id) {
                self.active = Some(id);
                events.push(SttEvent::SpeechStart);
            }
            if !text.trim().is_empty() {
                events.push(SttEvent::Transcript {
                    text,
                    is_final,
                    confidence: 1.,
                });
            }
            if is_final {
                self.active = None;
                self.done.insert(id);
                events.push(SttEvent::VadStop);
            }
        }
        events
    }
}

const BACKLOG: usize = 30 * 16000 * 2;

// Keep a short prefix only until the first preview. On a false hint we
// reopen the stopped native stream and replay every sample, including the
// pause. No model text escapes while a preview is outstanding.
const SECOND: usize = 16_000;
const QUIET: usize = 2400;

// Estimate the room from the quieter fifth of 10 ms windows. Freeze
// during speech and during verification so a word cannot raise its own
// acceptance threshold. Cap the estimate at 0.004 of full scale.
#[derive(Default)]
struct Room {
    power: [f32; 30],
    count: usize,
    n: usize,
    sum: f32,
    rms: f32,
}
impl Room {
    fn threshold(&self) -> f32 {
        // Use the maximum supported noise level during the first 100 ms
        // of microphone history. A fan spike must not freeze an empty estimate.
        let floor = if self.count < 10 { 0.004 } else { self.rms };
        (5.5 * floor).max(0.01)
    }

    fn sample(&mut self, x: f32) {
        self.sum += x * x;
        self.n += 1;
        if self.n == 160 {
            self.power[self.count % 30] = self.sum / 160.;
            self.count += 1;
            if self.count >= 10 {
                let mut history = self.power;
                let used = self.count.min(30);
                let (_, v, _) = history[..used].select_nth_unstable_by(used / 5, f32::total_cmp);
                self.rms = v.sqrt().min(0.004);
            }
            self.n = 0;
            self.sum = 0.;
        }
    }
}

#[derive(Default)]
struct Preview {
    room: Room,
    check_sum: f32,
    check_n: usize,
    audio: Vec<f32>,
    disabled: bool,
    quiet: usize,
    heard: bool,
    tail: usize,
    predicted: usize,
    result: Option<Vec<(u64, String, bool)>>,
}

impl Preview {
    fn observe(&mut self, audio: &[f32]) -> bool {
        // The replay cap only disables speculative decoding. Endpoint
        // detection continues for long phrases and after a cancelled guess.
        if !self.disabled {
            if self.audio.len() + audio.len() > 8 * SECOND {
                self.disabled = true;
                self.audio.clear();
            } else {
                self.audio.extend_from_slice(audio);
            }
        }
        for &sample in audio {
            if !self.heard {
                self.room.sample(sample);
            }
            if sample.abs() > self.room.threshold() {
                self.heard = true;
                self.quiet = 0;
            } else if self.heard {
                self.quiet += 1;
            }
        }
        !self.disabled && self.quiet >= QUIET
    }

    fn endpoint(&self) -> bool {
        self.heard && self.quiet >= 2 * QUIET
    }

    // Predict an ordinary 300 ms endpoint from the last signal. Count
    // already-received quiet samples once. The prediction is never added to
    // the replay buffer. Only real samples can confirm a prediction.
    fn predict(&mut self) -> usize {
        // Capture can arrive in 128 ms blocks. Predict only the missing
        // portion, otherwise a valid 300 ms tail triggers a full replay.
        self.predicted = (2 * QUIET).saturating_sub(self.quiet);
        self.predicted
    }

    // Echo cancellation can leave a few PCM counts even in a silent room.
    fn verification_floor(&self) -> f32 {
        self.room.rms.max(1. / 32768.)
    }

    fn hold(&mut self, audio: &[f32]) -> bool {
        self.tail += audio.len();
        if self.tail >= SECOND {
            return false;
        }
        let limit = 1.8 * self.verification_floor();
        for &x in audio {
            if x.abs() > 5.5 * self.verification_floor() {
                return false;
            }
            self.check_sum += x * x;
            self.check_n += 1;
            if self.check_n == 160 {
                if self.check_sum > 160. * limit * limit {
                    return false;
                }
                self.check_sum = 0.;
                self.check_n = 0;
            }
        }
        true
    }

    fn confirmed(&self) -> bool {
        self.check_sum <= self.check_n as f32 * (1.8 * self.verification_floor()).powi(2)
            && self.tail >= self.predicted.max(1)
            && self.result.as_ref().is_some_and(|v| {
                !v.is_empty()
                    && v.iter()
                        .all(|(_, text, done)| *done && !text.trim().is_empty())
            })
    }
}

enum Input {
    Finalize(tokio::sync::OwnedSemaphorePermit),
    Terms(CString),
    Audio(Instant, Vec<u8>, tokio::sync::OwnedSemaphorePermit),
}

fn queue_audio(budget: &Arc<Semaphore>, bytes: Vec<u8>) -> Result<Input, ()> {
    let permit = budget
        .clone()
        .try_acquire_many_owned(bytes.len() as u32)
        .map_err(|_| ())?;
    Ok(Input::Audio(Instant::now(), bytes, permit))
}
// Use the previous decode cost as the minimum audio duration, between one
// and ten seconds. At 16 kHz each millisecond holds 16 samples.
pub fn partial_interval(cost: Duration) -> usize {
    (cost.as_millis().min(10000) as usize * 16).clamp(16000, 160000)
}

fn partial_due(
    input: &mpsc::UnboundedReceiver<Input>,
    pending: usize,
    next: usize,
    delayed: bool,
) -> bool {
    !input.is_closed() && input.is_empty() && pending >= next && !delayed
}

fn worker(
    model: &Model,
    mut input: mpsc::UnboundedReceiver<Input>,
    output: &mpsc::Sender<SttEvent>,
) -> Result<(), ()> {
    let mut bias = CString::default();
    let mut since_preview = 0usize;
    let mut after_endpoint = false;
    let emit = |e| output.blocking_send(e).map_err(|_| ());
    loop {
        let mut lines = Lines::default();
        let mut stream = None;
        let mut preview = Preview::default();
        // The detector needs a quiet lead-in when the next word begins
        // immediately. Never copy speech or count padding toward a real pause.
        if after_endpoint {
            preview.audio.resize(SECOND / 5, 0.);
        }
        let mut pending = 0;
        let mut next_update = partial_interval(Duration::ZERO);
        let mut replayed = false;
        let close = loop {
            if output.is_closed() {
                return Ok(());
            }
            let (at, bytes, permit) = match input.blocking_recv() {
                None => break true,
                Some(Input::Finalize(_permit)) => break false,
                Some(Input::Terms(t)) => {
                    bias = t;
                    continue;
                }
                Some(Input::Audio(at, bytes, permit)) => (at, bytes, permit),
            };
            let audio = pcm16le_to_f32(&bytes);
            drop(permit);
            since_preview = since_preview.saturating_add(audio.len());
            let delayed = at.elapsed() > Duration::from_millis(500);
            if preview.result.is_some() {
                if preview.hold(&audio) {
                    preview.audio.extend_from_slice(&audio);
                    preview.observe(&audio);
                    if preview.endpoint() {
                        break false;
                    }
                    continue;
                }
                // Restore real audio before decoding a resumed or noisy phrase.
                // Account for previously held quiet once, never the predicted zeros.
                preview.result = None;
                let fresh = model.stream(&bias)?;
                fresh.push(&preview.audio)?;
                pending = preview.audio.len();
                preview.audio.clear();
                replayed = true;
                stream = Some(fresh);
            }
            if stream.is_none() {
                let fresh = model.stream(&bias)?;
                if !preview.audio.is_empty() {
                    fresh.push(&preview.audio)?;
                }
                stream = Some(fresh);
            }
            let s = stream.as_ref().ok_or(())?;
            s.push(&audio)?;
            pending += audio.len();
            let hint = preview.observe(&audio);
            if preview.endpoint() {
                break false;
            }
            if hint
                && since_preview >= SECOND
                && lines.done.is_empty()
                && !delayed
                && !input.is_closed()
                && input.is_empty()
            {
                preview.disabled = true;
                since_preview = 0;
                let zeros = [0.; 2 * QUIET];
                s.push(&zeros[..preview.predict()])?;
                preview.result = Some(s.read(true)?);
                stream = None;
                continue;
            }
            if partial_due(&input, pending, next_update, delayed) {
                pending = 0;
                let start = Instant::now();
                let partial = s.read(false)?;
                next_update = partial_interval(start.elapsed());
                for e in lines.after_replay(partial, &mut replayed) {
                    emit(e)?;
                }
                if !lines.done.is_empty() {
                    preview.disabled = true;
                    preview.audio.clear();
                }
            }
        };
        after_endpoint = preview.endpoint();
        let result = if let Some(s) = stream {
            s.read(true)?
        } else if preview.confirmed() {
            preview.result.take().ok_or(())?
        } else if preview.result.is_some() {
            let fresh = model.stream(&bias)?;
            fresh.push(&preview.audio)?;
            replayed = true;
            fresh.read(true)?
        } else {
            Vec::new()
        };
        let events = lines.after_replay(result, &mut replayed);
        if !close && events.is_empty() && lines.done.is_empty() {
            emit(SttEvent::VadStop)?;
        }
        for e in events {
            emit(e)?;
        }
        if close {
            break;
        }
    }
    Ok(())
}

pub enum Engine {
    Streaming(Arc<Model>),
    Offline(Arc<super::OfflineRecognizer>, super::VadModelConfig),
}

fn offline(
    model: &super::OfflineRecognizer,
    config: &super::VadModelConfig,
    mut input: mpsc::UnboundedReceiver<Input>,
    output: &mpsc::Sender<SttEvent>,
) -> Result<(), ()> {
    let vad = super::VoiceActivityDetector::create(config, 30.).ok_or(())?;
    let mut speaking = false;
    let emit = |e| output.blocking_send(e).map_err(|_| ());
    loop {
        if output.is_closed() {
            return Ok(());
        }
        let finish = match input.blocking_recv() {
            Some(Input::Audio(_, bytes, _permit)) => {
                vad.accept_waveform(&pcm16le_to_f32(&bytes));
                if vad.detected() && !speaking {
                    emit(SttEvent::SpeechStart)?;
                }
                speaking = vad.detected();
                false
            }
            Some(Input::Terms(_)) => continue,
            Some(Input::Finalize(_permit)) => {
                vad.flush();
                speaking = false;
                false
            }
            None => {
                vad.flush();
                true
            }
        };
        while !vad.is_empty() {
            let text = super::decode_front_segment(model, &vad);
            vad.pop();
            if !text.trim().is_empty() {
                emit(SttEvent::Transcript {
                    text,
                    is_final: true,
                    confidence: 1.,
                })?;
            }
            emit(SttEvent::VadStop)?;
        }
        if finish {
            return Ok(());
        }
    }
}

pub async fn serve(stream: Connection, engine: Engine, slot: Arc<Semaphore>) {
    let Ok(permit) = slot.try_acquire_owned() else {
        return super::respond_http(stream, 503, "application/json", br#"{"error":"busy"}"#).await;
    };
    let Ok(Ok(ws)) = tokio::time::timeout(
        Duration::from_secs(5),
        tokio_tungstenite::accept_async_with_config(
            stream,
            Some(tokio_tungstenite::tungstenite::protocol::WebSocketConfig {
                max_message_size: Some(32000),
                max_frame_size: Some(32000),
                ..Default::default()
            }),
        ),
    )
    .await
    else {
        return;
    };
    let (mut write, mut read) = ws.split();
    // One permit per byte, released as the worker consumes it. The channel
    // charges a nominal frame for each control to bound queued flushes.
    let budget = Arc::new(Semaphore::new(BACKLOG));
    let (tx, rx) = mpsc::unbounded_channel();
    let (results, mut events) = mpsc::channel(32);
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let _scratch = super::ReleaseScratch;
        let result = match engine {
            Engine::Streaming(model) => worker(&model, rx, &results),
            Engine::Offline(model, config) => offline(&model, &config, rx, &results),
        };
        if result.is_err() {
            let _ = results.blocking_send(SttEvent::Error {
                code: "recognition_failed",
            });
        }
    });
    let mut input = Some(tx);
    let mut first = true;
    loop {
        let event = tokio::select! {
            _ = tokio::time::sleep(Duration::from_secs(120)) => break,
            value = events.recv() => match value { Some(v) => v, None => break },
            value = read.next(), if input.is_some() => {
                let msg = match value {
                    Some(Ok(Message::Text(text))) if text == "close" => {
                        input.take();
                        continue;
                    }
                    Some(Ok(Message::Text(text))) if text=="finalize" =>
                        budget.clone().try_acquire_many_owned(800).map(Input::Finalize).map_err(|_| "audio_backlog"),
                    Some(Ok(Message::Text(text))) if first => terms(&text).map(Input::Terms).map_err(|_| "invalid_input"),
                    Some(Ok(Message::Binary(bytes))) if !bytes.is_empty() && bytes.len() % 2 == 0 =>
                        queue_audio(&budget,bytes).map_err(|_| "audio_backlog"),
                    Some(Ok(Message::Ping(_))) => {
                        // Tungstenite enqueues the matching pong on read.
                        if !matches!(tokio::time::timeout(Duration::from_secs(5), write.flush()).await,
                            Ok(Ok(()))) { break; }
                        continue;
                    }
                    Some(Ok(Message::Pong(_))) => continue,
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                    _ => Err("invalid_input"),
                };
                first = false;
                match msg {
                    Ok(item) => {
                        if input.as_ref().is_some_and(|tx| tx.send(item).is_ok()) { continue; }
                        SttEvent::Error { code: "audio_backlog" }
                    }
                    Err(code) => SttEvent::Error { code },
                }
            }
        };
        let Ok(json) = serde_json::to_string(&event) else {
            break;
        };
        if !matches!(
            tokio::time::timeout(Duration::from_secs(5), write.send(Message::Text(json))).await,
            Ok(Ok(()))
        ) || matches!(event, SttEvent::Error { .. })
        {
            break;
        }
    }
    let _ = tokio::time::timeout(Duration::from_secs(2), write.close()).await;
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn keyterms_are_bounded_words() {
        assert!(terms(r#"{"keyterms":["AppMage","Open Projects"]}"#).is_ok());
        let filtered =
            terms(r#"{"keyterms":["C++","Node.js","R&D","A/B","a,b","---","","file:///name"]}"#)
                .unwrap();
        assert_eq!(filtered.to_bytes(), b"C++,Node.js,R&D,A/B");
        for many in [vec!["yes".to_owned(); 101], vec!["a".repeat(4097)]] {
            assert!(terms(&serde_json::json!({"keyterms":many}).to_string()).is_err());
        }
    }
    #[test]
    fn room_noise_does_not_confirm_resumed_speech() {
        for floor in [0.001, 0.003162] {
            let mut p = Preview::default();
            assert!(!p.observe(&[0.012]));
            assert!(!p.heard);
            for _ in 0..12 {
                assert!(!p.observe(&[floor; 400]));
            }
            assert!(!p.observe(&[0.07; 400]));
            assert!(p.observe(&[floor; QUIET]));
            assert_eq!(p.predict(), QUIET);
            p.result = Some(vec![(1, "test".into(), true)]);
            for _ in 0..6 {
                assert!(p.hold(&[floor; 400]));
            }
            assert!(p.confirmed());
            assert!(p.hold(&[floor * 3.; 80]));
            assert!(!p.confirmed());
            assert!(!p.hold(&[floor * 3.; 80]));
        }
    }

    #[test]
    fn predicted_silence_requires_matching_real_samples() {
        let mut preview = Preview::default();
        preview.observe(&[0.5]);
        preview.observe(&[0.001; QUIET]);
        assert_eq!(preview.predict(), QUIET);
        assert_eq!(preview.audio.len(), QUIET + 1);
        preview.result = Some(vec![(1, "test".into(), true)]);
        assert!(preview.hold(&[0.; QUIET - 1]));
        assert!(!preview.confirmed());
        assert!(preview.hold(&[0.]));
        assert!(preview.confirmed());
    }

    #[test]
    fn preview_never_confirms_a_short_tail_or_drops_a_faint_word() {
        let mut preview = Preview::default();
        assert!(!preview.observe(&[0.; QUIET]));
        assert!(!preview.observe(&[0.5]));
        assert!(!preview.observe(&[0.; QUIET - 1]));
        assert!(preview.observe(&[0.]));
        preview.result = Some(vec![(1, "test".into(), true)]);
        preview.predict();
        assert!(preview.hold(&[0.; QUIET - 1]));
        assert!(!preview.confirmed());
        assert!(preview.hold(&[0.]));
        assert!(preview.confirmed());
        assert!(!preview.hold(&[6. / 32768.]));
        assert!(!preview.hold(&[0.; SECOND]));
    }

    #[test]
    fn capture_block_can_complete_preview_with_residual_noise() {
        let mut p = Preview::default();
        p.observe(&[0.5]);
        p.observe(&[0.; 3500]);
        assert_eq!(p.predict(), 1300);
        p.result = Some(vec![(1, "test".into(), true)]);
        assert!(p.hold(&[1. / 32768.; 2048]));
        assert!(p.confirmed());
    }

    #[test]
    fn continuous_audio_ends_after_real_quiet_even_without_a_preview() {
        for long in [false, true] {
            let mut p = Preview::default();
            p.observe(&[0.002; 4800]);
            if long {
                p.observe(&vec![0.4; 9 * SECOND]);
            }
            assert!(!p.endpoint());
            p.observe(&[0.5]);
            p.observe(&[0.002; 2 * QUIET - 1]);
            assert!(!p.endpoint());
            p.observe(&[0.4]);
            p.observe(&[0.002; 2 * QUIET - 1]);
            assert!(!p.endpoint());
            p.observe(&[0.002]);
            assert!(p.endpoint());
            assert_eq!(p.disabled, long);
        }
    }

    #[test]
    fn replay_keeps_a_single_speech_start() {
        let mut lines = Lines::default();
        lines.update(vec![(7, "open".into(), false)]);
        let mut replayed = true;
        let events = lines.after_replay(vec![(9, "open mail".into(), true)], &mut replayed);
        assert!(!replayed);
        assert!(matches!(
            events.as_slice(),
            [
                SttEvent::Transcript { is_final: true, .. },
                SttEvent::VadStop
            ]
        ));
    }

    #[test]
    fn quiet_frames_share_the_same_decode_budget() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let budget = Arc::new(Semaphore::new(BACKLOG));
        let next = partial_interval(Duration::ZERO);
        let mut pending = 0;
        let mut updates = Vec::new();
        for frame in 1..=60 {
            let pcm = if frame <= 40 {
                vec![1; 800]
            } else {
                vec![0; 800]
            };
            assert!(tx.send(queue_audio(&budget, pcm).unwrap()).is_ok());
            assert!(!partial_due(&rx, next, next, false));
            let Input::Audio(_, bytes, _permit) = rx.try_recv().unwrap() else {
                panic!()
            };
            pending += pcm16le_to_f32(&bytes).len();
            if partial_due(&rx, pending, next, false) {
                updates.push(frame);
                pending = 0;
            }
        }
        assert_eq!(updates, vec![40]);
        assert!(!partial_due(&rx, next, next, true));
        drop(tx);
        assert!(!partial_due(&rx, next, next, false));
    }

    #[test]
    fn stalled_worker_receives_all_thirty_seconds_in_order() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let budget = Arc::new(Semaphore::new(BACKLOG));
        // Hold the reader until the entire backlog has been injected.
        for n in 0..1200 {
            let frame = queue_audio(&budget, vec![n as u8; 800]).unwrap();
            assert!(tx.send(frame).is_ok());
        }
        assert!(queue_audio(&budget, vec![0; 2]).is_err());
        for n in 0..1200 {
            let Input::Audio(_, bytes, _permit) = rx.try_recv().unwrap() else {
                panic!()
            };
            assert_eq!(bytes, vec![n as u8; 800]);
        }
        assert_eq!(budget.available_permits(), BACKLOG);
    }

    #[test]
    fn a_partial_turns_into_one_final() {
        let mut lines = Lines::default();
        assert!(matches!(
            lines.update(vec![(7, "open".into(), false)]).as_slice(),
            [
                SttEvent::SpeechStart,
                SttEvent::Transcript {
                    is_final: false,
                    ..
                }
            ]
        ));
        assert!(matches!(
            lines
                .update(vec![(7, "open settings".into(), true)])
                .as_slice(),
            [
                SttEvent::Transcript { is_final: true, .. },
                SttEvent::VadStop
            ]
        ));
        assert!(
            lines
                .update(vec![(7, "open settings".into(), true)])
                .is_empty()
        );
    }
}
