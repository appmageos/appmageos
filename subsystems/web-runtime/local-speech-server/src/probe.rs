//! A fixed synthetic Phonon sentence, 16 kHz mono s16le. No microphone or disk I/O.
use super::{Connection, read_http_request_body, respond_http};
use serde_json::{Value, json};
use std::{
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::sync::{OnceCell, Semaphore};

#[derive(Clone, Default)]
pub struct Probe(Arc<OnceCell<Value>>);

pub fn listen(model: &super::moonshine::Model) -> Result<(usize, Option<u128>), ()> {
    let audio = super::pcm16le_to_f32(include_bytes!("check.pcm"));
    let s = model.stream(c"")?;
    let mut heard = false;
    // Use the same partial cadence as microphone input. Forcing an
    // additional decode on the final short block penalizes slower CPUs.
    let mut remaining = audio.as_slice();
    let mut next = super::listen::partial_interval(Duration::ZERO);
    while remaining.len() > next {
        let (block, tail) = remaining.split_at(next);
        remaining = tail;
        s.push(block)?;
        let start = Instant::now();
        heard |= s.read(false)?.iter().any(|(_, t, f)| *f && !t.is_empty());
        next = super::listen::partial_interval(start.elapsed());
    }
    s.push(remaining)?;
    heard |= s.read(true)?.iter().any(|(_, t, f)| *f && !t.is_empty());
    if !heard {
        return Err(());
    }
    Ok((audio.len() / 16, None))
}

impl Probe {
    pub async fn health(&self, stream: Connection) {
        if let Some(report) = self.0.get() {
            if report["keepsUp"] != true {
                return reply(stream, 503, report).await;
            }
        }
        respond_http(stream, 200, "text/plain", b"ok").await;
    }
    pub async fn run<F>(
        &self,
        mut stream: Connection,
        kind: &'static str,
        slot: Arc<Semaphore>,
        measure: F,
    ) where
        F: FnOnce(Instant) -> Result<(usize, Option<u128>), ()> + Send + 'static,
    {
        let Ok(Ok(bytes)) =
            tokio::time::timeout(Duration::from_secs(5), read_http_request_body(&mut stream)).await
        else {
            return;
        };
        let Ok(Value::Object(_)) = serde_json::from_slice(&bytes) else {
            return reply(stream, 400, &json!({"error":"invalid_input"})).await;
        };
        let result = self
            .0
            .get_or_try_init(|| async move {
                let permit = slot.try_acquire_owned().map_err(|_| "busy")?;
                let task = tokio::task::spawn_blocking(move || -> Result<Value, &'static str> {
                    let _permit = permit;
                    let _scratch = super::ReleaseScratch;
                    let start = Instant::now();
                    let (audio, first) = measure(start).map_err(|_| "engine_failed")?;
                    let elapsed = start.elapsed().as_millis();
                    let ok = audio > 0 && elapsed < audio as u128;
                    Ok(json!({
                        "version": 1, "kind": kind, "elapsedMs": elapsed,
                        "audioMs": audio, "firstMs": first, "keepsUp": ok
                    }))
                });
                tokio::time::timeout(Duration::from_secs(15), task)
                    .await
                    .map_err(|_| "too_slow")?
                    .map_err(|_| "engine_failed")?
            })
            .await;
        match result {
            Ok(body) => reply(stream, 200, body).await,
            Err(_reason) => reply(stream, 503, &json!({"keepsUp":false})).await,
        }
    }
}

async fn reply(stream: Connection, code: u16, value: &Value) {
    respond_http(
        stream,
        code,
        "application/json",
        value.to_string().as_bytes(),
    )
    .await
}

pub async fn unavailable(path: std::path::PathBuf) {
    super::serve(path, move |mut stream, route| async move {
        if route.starts_with("/v1/") && route != "/v1/stt" {
            let _ =
                tokio::time::timeout(Duration::from_secs(5), read_http_request_body(&mut stream))
                    .await;
        }
        reply(stream, 503, &json!({"keepsUp":false})).await
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[tokio::test]
    async fn cache_is_per_runner_and_reused() {
        let test = Probe::default();
        let slot = Arc::new(Semaphore::new(1));
        for pass in 0..2 {
            let (client, mut peer) = Connection::pair().unwrap();
            peer.write_all(b"POST /v1/self-check HTTP/1.1\r\nContent-Length: 2\r\n\r\n{}")
                .await
                .unwrap();
            test.run(client, "stt", slot.clone(), move |_| {
                assert_eq!(pass, 0);
                Ok((1000, None))
            })
            .await;
            let mut response = String::new();
            peer.read_to_string(&mut response).await.unwrap();
            let value: Value =
                serde_json::from_str(response.split_once("\r\n\r\n").unwrap().1).unwrap();
            assert_eq!(value["keepsUp"], true);
            assert!(value["firstMs"].is_null());
        }
    }
}
