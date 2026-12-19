//! Binding a fixed listener address that a previous shell may still hold.
//!
//! When the desktop shell is restarted (e.g. by `just sync -a`), the old process
//! can still own a fixed port such as the window bridge on 127.0.0.1:7081 for a
//! moment, or another process can briefly hold it. A one-shot bind then fails and
//! the new shell runs without the listener for the rest of its life (found on
//! hardware 2026-12-12: listWindows returned [] until the shell was restarted by
//! hand). Every fixed-address listener the shell owns binds through here instead:
//! it retries with backoff until the address is free, so the listener comes up as
//! soon as the old owner lets go.
//!
//! SO_REUSEADDR: tokio's `TcpListener::bind` already sets it on Unix (through mio),
//! so a port left only in TIME_WAIT by the old shell's connections binds at once.
//! What it cannot (and must not) override is another socket still listening; that
//! is the case the retry covers.

use std::future::Future;
use std::io;
use std::time::{Duration, Instant};
use tokio::net::TcpListener;

/// How long and how often a bind is retried.
#[derive(Clone, Copy, Debug)]
pub struct BindBackoff {
    /// Delay after the first failure; doubled after each further failure.
    pub initial: Duration,
    /// Largest delay during the fast phase.
    pub max: Duration,
    /// How long the fast (doubling) phase lasts, measured from the first attempt.
    pub fast_phase: Duration,
    /// Delay between attempts after the fast phase. Retrying never stops.
    pub slow: Duration,
}

impl BindBackoff {
    /// 100 ms doubling up to 2 s for 30 s, then every 10 s for as long as it takes.
    pub const DEFAULT: BindBackoff = BindBackoff {
        initial: Duration::from_millis(100),
        max: Duration::from_secs(2),
        fast_phase: Duration::from_secs(30),
        slow: Duration::from_secs(10),
    };

    /// The delay before the next attempt, given the previous delay and the time
    /// since the first attempt.
    fn next_delay(&self, previous: Option<Duration>, elapsed: Duration) -> Duration {
        if elapsed >= self.fast_phase {
            return self.slow;
        }
        match previous {
            None => self.initial,
            Some(delay) => delay.saturating_mul(2).min(self.max),
        }
    }
}

/// Calls `bind` until it succeeds, sleeping per `backoff` between failures.
///
/// Logs the first failure, any failure with a different error and the switch to
/// the slow phase once each at warn level (stderr, the shell's warn channel), and
/// the success at info level (stdout) with the number of attempts it took.
pub async fn bind_with_retry<T, F, Fut>(label: &str, backoff: BindBackoff, mut bind: F) -> T
where
    F: FnMut() -> Fut,
    Fut: Future<Output = io::Result<T>>,
{
    let started = Instant::now();
    let mut attempts: u32 = 0;
    let mut delay: Option<Duration> = None;
    let mut last_error: Option<String> = None;
    let mut announced_slow = false;
    loop {
        attempts += 1;
        match bind().await {
            Ok(value) => {
                if attempts == 1 {
                    println!("[listener] {label}: listening");
                } else {
                    println!(
                        "[listener] {label}: listening after {attempts} attempts ({} ms)",
                        started.elapsed().as_millis()
                    );
                }
                return value;
            }
            Err(err) => {
                let message = err.to_string();
                let elapsed = started.elapsed();
                let next = backoff.next_delay(delay, elapsed);
                if last_error.as_deref() != Some(message.as_str()) {
                    eprintln!("[listener] WARN {label}: bind failed ({message}); retrying until the address is free");
                    last_error = Some(message);
                }
                if elapsed >= backoff.fast_phase && !announced_slow {
                    eprintln!(
                        "[listener] WARN {label}: still not bound after {} s; retrying every {} s",
                        elapsed.as_secs(),
                        backoff.slow.as_secs()
                    );
                    announced_slow = true;
                }
                delay = Some(next);
                tokio::time::sleep(next).await;
            }
        }
    }
}

/// Binds a TCP listener on `addr`, retrying with [`BindBackoff::DEFAULT`] until it is free.
pub async fn bind_tcp(label: &str, addr: &str) -> TcpListener {
    bind_tcp_with(label, addr, BindBackoff::DEFAULT).await
}

async fn bind_tcp_with(label: &str, addr: &str, backoff: BindBackoff) -> TcpListener {
    bind_with_retry(&format!("{label} on {addr}"), backoff, || TcpListener::bind(addr.to_string())).await
}

#[cfg(test)]
mod tests {
    use super::*;

    const FAST: BindBackoff = BindBackoff {
        initial: Duration::from_millis(20),
        max: Duration::from_millis(100),
        fast_phase: Duration::from_secs(5),
        slow: Duration::from_millis(200),
    };

    #[test]
    fn delay_doubles_up_to_max_then_goes_slow() {
        let b = BindBackoff::DEFAULT;
        let mut delay = None;
        let mut seen = Vec::new();
        for _ in 0..7 {
            let next = b.next_delay(delay, Duration::from_secs(1));
            seen.push(next.as_millis());
            delay = Some(next);
        }
        assert_eq!(seen, vec![100, 200, 400, 800, 1600, 2000, 2000]);
        assert_eq!(b.next_delay(delay, Duration::from_secs(30)), Duration::from_secs(10));
    }

    /// The restart race: the old owner still listens when the new shell binds, and
    /// lets go 300 ms later. A one-shot bind fails here; the retrying bind must come
    /// up on the same address once it is free.
    #[tokio::test]
    async fn binds_once_the_previous_owner_releases_the_port() {
        let holder = std::net::TcpListener::bind("127.0.0.1:0").expect("holder bind");
        let addr = holder.local_addr().expect("holder addr").to_string();
        assert!(TcpListener::bind(&addr).await.is_err(), "port must be busy while the holder listens");
        let release = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(300));
            drop(holder);
        });
        let started = Instant::now();
        let listener = tokio::time::timeout(Duration::from_secs(5), bind_tcp_with("test bridge", &addr, FAST))
            .await
            .expect("bind must succeed once the port is released");
        release.join().expect("release thread");
        assert_eq!(listener.local_addr().expect("bound addr").to_string(), addr);
        assert!(started.elapsed() >= Duration::from_millis(250), "bound before the holder released the port");
        // The listener is live: a client can connect.
        let accept = tokio::spawn(async move { listener.accept().await.map(|_| ()) });
        tokio::net::TcpStream::connect(&addr).await.expect("connect");
        accept.await.expect("accept task").expect("accept");
    }
}
