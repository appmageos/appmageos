//! Which monitor a remote desktop shows, and what happens to it while it is shown.
//!
//! A session starts on the main monitor and asks for it by name: the first one in a list is not
//! always the main one. While it runs, the input broker program tells every change of the
//! monitors (`--watch-monitors`). A monitor that was unplugged ends its capture without a word,
//! and the source would then repeat its last frame for ever, so the session starts again on the
//! monitor that is the main one by then. The viewer can also choose what is shown (`View`).

use std::future::Future;
use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

use serde::Deserialize;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::sync::mpsc;
use tracing::{info, warn};

const INPUT_BROKER: &str = "/usr/lib/appmage/appmage-remote-inputd";
/// Turning or resizing a monitor takes several steps; only the result counts.
const SETTLED: Duration = Duration::from_millis(700);

#[derive(Debug, Clone, PartialEq)]
pub struct Monitor {
    pub name: String,
    pub x: i64,
    pub y: i64,
    /// Pixels of the current mode, before rotation.
    pub width: i32,
    pub height: i32,
    /// The Wayland name of the rotation: normal, 90, 180, 270, flipped, flipped-90 and so on.
    pub transform: String,
    pub scale: f64,
    /// Maker and model, for people; empty when the monitor does not say.
    pub label: String,
}

/// What a session shows.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum View {
    /// The main monitor.
    Main,
    Named(String),
    /// Every monitor, in one picture by their places.
    All,
}

impl Monitor {
    /// The size of the upright picture.
    pub fn picture_size(&self) -> (i32, i32) {
        if self.transform.ends_with("90") || self.transform.ends_with("270") {
            (self.height, self.width)
        } else {
            (self.width, self.height)
        }
    }

    /// The size in the units of the monitors' places.
    pub fn layout_size(&self) -> (i64, i64) {
        let (width, height) = self.picture_size();
        ((width as f64 / self.scale).round() as i64, (height as f64 / self.scale).round() as i64)
    }
}

/// Where the monitors are together: left, top, width, height.
fn bounds(monitors: &[Monitor]) -> (i64, i64, i64, i64) {
    let left = monitors.iter().map(|m| m.x).min().unwrap_or(0);
    let top = monitors.iter().map(|m| m.y).min().unwrap_or(0);
    let right = monitors.iter().map(|m| m.x + m.layout_size().0).max().unwrap_or(0);
    let bottom = monitors.iter().map(|m| m.y + m.layout_size().1).max().unwrap_or(0);
    (left, top, right - left, bottom - top)
}

/// The picture of all monitors together: its size, at most 4K, and each monitor's place in it
/// (x, y, width, height). An unbound pointer moves over the same space.
pub fn together(monitors: &[Monitor]) -> ((i32, i32), Vec<(i32, i32, i32, i32)>) {
    let (left, top, width, height) = bounds(monitors);
    let factor = f64::min(1.0, f64::min(3840.0 / width.max(1) as f64, 2160.0 / height.max(1) as f64));
    let at = |value: i64| (value as f64 * factor).round() as i32;
    let places = monitors.iter().map(|monitor| {
        let (w, h) = monitor.layout_size();
        let (x, y) = (at(monitor.x - left), at(monitor.y - top));
        (x, y, at(monitor.x - left + w) - x, at(monitor.y - top + h) - y)
    }).collect();
    (((at(width) + 1) & !1, (at(height) + 1) & !1), places)
}

/// The monitors for the viewer's picker and its small map.
pub fn describe(monitors: &[Monitor], main: Option<&str>) -> serde_json::Value {
    monitors.iter().map(|monitor| {
        let (width, height) = monitor.layout_size();
        serde_json::json!({
            "name": monitor.name, "label": monitor.label, "builtIn": rank(&monitor.name) == 0,
            "x": monitor.x, "y": monitor.y, "width": width, "height": height,
            "main": main == Some(monitor.name.as_str()),
        })
    }).collect()
}

/// The monitors that are switched on, from `wlr-randr --json`.
pub fn parse(json: &serde_json::Value) -> Vec<Monitor> {
    let list = json.as_array().or_else(|| json.get("outputs").and_then(|v| v.as_array()));
    let number = |value: &serde_json::Value, key: &str| value.get(key).and_then(|v| v.as_i64()).unwrap_or(0);
    list.into_iter()
        .flatten()
        .filter(|output| output["enabled"].as_bool().unwrap_or(false))
        .filter_map(|output| {
            let mode = output["modes"].as_array().and_then(|modes| modes.iter().find(|m| m["current"].as_bool().unwrap_or(false)));
            let size = mode.unwrap_or(output);
            Some(Monitor {
                name: output["name"].as_str()?.to_string(),
                x: number(&output["position"], "x"),
                y: number(&output["position"], "y"),
                width: number(size, "width") as i32,
                height: number(size, "height") as i32,
                transform: output["transform"].as_str().unwrap_or("normal").to_string(),
                scale: output["scale"].as_f64().filter(|scale| *scale > 0.0).unwrap_or(1.0),
                label: ["make", "model"].iter()
                    .filter_map(|key| output[*key].as_str().map(str::trim).filter(|text| !text.is_empty() && *text != "Unknown"))
                    .collect::<Vec<_>>().join(" "),
            })
        })
        .collect()
}

/// The monitors that are switched on now; empty when the compositor does not answer.
pub fn connected() -> Vec<Monitor> {
    answered().unwrap_or_default()
}

/// The same, or nothing when the compositor does not answer.
fn answered() -> Option<Vec<Monitor>> {
    std::process::Command::new("timeout")
        .args(["0.5s", "wlr-randr", "--json"])
        .output()
        .or_else(|_| std::process::Command::new("wlr-randr").arg("--json").output())
        .ok()
        .filter(|output| output.status.success())
        .and_then(|output| serde_json::from_slice(&output.stdout).ok())
        .map(|json| parse(&json))
}

/// How long screens that sleep get to come on.
const WAKING: Duration = Duration::from_secs(4);
const LOCK_UNIT: &str = "os-shell-lock.service";

/// Screens that sleep have no picture to capture: the capture program then ends with an error, and
/// a computer left alone for a few minutes could not be reached. Wakes them and waits for the first.
///
/// Waking counts as input and starts the idle timers again, so the lock that follows the screens turning off
/// would never come while a viewer stays connected: it comes first here. Without it the screens stay off.
pub async fn wake(wayland_display: &str) {
    wake_with(
        || async { tokio::task::spawn_blocking(answered).await.ok().flatten().map(|monitors| !monitors.is_empty()) },
        || async { lock_when_due().await && crate::input::wayfire::wake_screens(wayland_display).await },
        WAKING,
    )
    .await;
}

/// Whether the timers of this session (`PowerPolicy.js` writes them from Settings > Power) lock after the screens
/// turn off. No file: there are no timers, or the person turned the lock off.
fn locks_after_screens(timers: std::io::Result<String>) -> bool {
    match timers {
        Ok(text) => text.lines().any(|line| line.starts_with("timeout ") && line.contains(LOCK_UNIT)),
        Err(error) => error.kind() != std::io::ErrorKind::NotFound,
    }
}

/// Locks when the timers would; false when it was due and didn't happen.
async fn lock_when_due() -> bool {
    let Some(runtime) = std::env::var_os("XDG_RUNTIME_DIR") else { return false; };
    if !locks_after_screens(tokio::fs::read_to_string(PathBuf::from(runtime).join("appmage/idle.conf")).await) {
        return true;
    }
    // Returns once the compositor holds the lock (Type=notify, 15 s at most); at once when it already does.
    let mut lock = tokio::process::Command::new("systemctl");
    lock.args(["--user", "start", LOCK_UNIT]).stdout(Stdio::null()).stderr(Stdio::null()).kill_on_drop(true);
    let locked = matches!(tokio::time::timeout(Duration::from_secs(17), lock.status()).await, Ok(Ok(status)) if status.success());
    if !locked {
        warn!("The screens sleep and the lock did not start; they are not woken");
    }
    locked
}

/// `lit`: whether a screen is on, or nothing when that is not known.
async fn wake_with<L: Future<Output = Option<bool>>, W: Future<Output = bool>>(lit: impl Fn() -> L, wake: impl FnOnce() -> W, patience: Duration) -> bool {
    // A busy compositor that answers late does not mean that the screens sleep: a desktop in use must not lock.
    let deadline = tokio::time::Instant::now() + patience;
    loop {
        match lit().await {
            Some(true) => return true,
            Some(false) => break,
            None if tokio::time::Instant::now() >= deadline => {
                warn!("The compositor does not say whether the screens are on; nothing is woken");
                return false;
            }
            None => tokio::time::sleep(Duration::from_millis(100)).await,
        }
    }
    if !wake().await {
        warn!("The screens are off and were not woken");
        return false;
    }
    let deadline = tokio::time::Instant::now() + patience;
    while tokio::time::Instant::now() < deadline {
        if lit().await == Some(true) {
            info!("Woke the screens for a remote viewer");
            return true;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    warn!("The screens were asked to wake and stayed off");
    false
}

/// Built-in screens first; the compositor's stand-in while no monitor is connected last.
fn rank(name: &str) -> u8 {
    if ["eDP", "LVDS", "DSI"].iter().any(|kind| name.starts_with(kind)) {
        0
    } else if name.starts_with("HEADLESS") || name.starts_with("NOOP") {
        2
    } else {
        1
    }
}

/// The main monitor, by the rule the desktop itself uses (`shell/src/outputs.rs` `main_output`): the
/// chosen one while connected, else the built-in screen, else the one furthest left and up.
pub fn main_monitor<'a>(monitors: &'a [Monitor], chosen: Option<&str>) -> Option<&'a Monitor> {
    monitors
        .iter()
        .find(|monitor| chosen.is_some_and(|name| !name.is_empty() && monitor.name == name))
        .or_else(|| monitors.iter().min_by_key(|m| (rank(&m.name), m.x, m.y, m.name.clone())))
}

/// `mainMonitor` in the person's display settings.
pub fn chosen_main() -> Option<String> {
    let base = std::env::var_os("XDG_CONFIG_HOME")
        .filter(|dir| !dir.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".config")))?;
    let settings: serde_json::Value = serde_json::from_slice(&std::fs::read(base.join("desktop-config/display.json")).ok()?).ok()?;
    settings["mainMonitor"].as_str().filter(|name| !name.is_empty()).map(str::to_string)
}

/// The `videoflip` that turns a captured frame upright. The compositor hands over what it sends to
/// the monitor, which is turned the other way when the monitor stands on its side.
pub fn upright_filter(transform: &str) -> &'static str {
    match transform {
        "90" => "! videoflip video-direction=90r",
        "180" => "! videoflip video-direction=180",
        "270" => "! videoflip video-direction=90l",
        "flipped" => "! videoflip video-direction=horiz",
        "flipped-90" => "! videoflip video-direction=ul-lr",
        "flipped-180" => "! videoflip video-direction=vert",
        "flipped-270" => "! videoflip video-direction=ur-ll",
        _ => "",
    }
}

/// What happened to the monitors.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Change {
    Unplugged,
    /// Turned or given another resolution: the running capture has the old shape.
    Reshaped,
    /// The shown one is as before, but the list may not be. With all monitors shown, any change.
    Others,
}

impl Change {
    pub fn name(self) -> &'static str {
        match self {
            Change::Unplugged => "unplugged",
            Change::Reshaped => "reshaped",
            Change::Others => "others",
        }
    }
}

/// One monitor in a line of `--watch-monitors`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
struct Seen {
    name: String,
    width: i32,
    height: i32,
    transform: i32,
}

fn judge(viewed: &str, first: Option<&Seen>, now: &[Seen]) -> Option<Change> {
    match now.iter().find(|monitor| monitor.name == viewed) {
        None => Some(Change::Unplugged),
        Some(monitor) if first.is_some_and(|first| first != monitor) => Some(Change::Reshaped),
        Some(_) => None,
    }
}

/// Tells what happens to the monitors: at most once that the capture of `viewed` must start again, and every time
/// that something else changed. Without a name, all monitors are shown and every change is `Others`.
pub fn watch(viewed: Option<String>) -> mpsc::Receiver<Change> {
    let program = std::env::var("APPMAGE_REMOTE_INPUTD").unwrap_or_else(|_| INPUT_BROKER.to_string());
    let (tell, told) = mpsc::channel(1);
    tokio::spawn(async move {
        let spawned = tokio::process::Command::new(&program)
            .arg("--watch-monitors")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn();
        let mut child = match spawned {
            Ok(child) => child,
            Err(error) => {
                warn!(monitor = ?viewed, error = %error, "Cannot follow the monitors; an unplugged one will not be noticed");
                return std::future::pending().await;
            }
        };
        let Some(stdout) = child.stdout.take() else { return };
        let mut lines = BufReader::new(stdout).lines();
        let mut first: Option<Seen> = None;
        let mut started = false;
        let mut pending: Option<Change> = None;
        loop {
            let line = tokio::select! {
                // The session ended.
                _ = tell.closed() => return,
                line = lines.next_line() => line,
                _ = tokio::time::sleep(SETTLED), if pending.is_some() => {
                    if pending != Some(Change::Others) {
                        break;
                    }
                    pending = None;
                    if tell.send(Change::Others).await.is_err() {
                        return;
                    }
                    continue;
                }
            };
            let Ok(Some(line)) = line else {
                warn!(monitor = ?viewed, "The monitor watch ended");
                return std::future::pending().await;
            };
            let Ok(now) = serde_json::from_str::<Vec<Seen>>(&line) else { continue };
            // The compositor repeats a monitor for a change of its place too.
            let changed = std::mem::replace(&mut started, true).then_some(Change::Others);
            pending = match &viewed {
                Some(viewed) => judge(viewed, first.as_ref(), &now).or(changed),
                None => changed,
            };
            if first.is_none() {
                first = now.into_iter().find(|monitor| Some(&monitor.name) == viewed.as_ref());
            }
            if pending == Some(Change::Unplugged) {
                break;
            }
        }
        if let Some(change) = pending {
            info!(monitor = ?viewed, change = change.name(), "The monitor being shown changed; the picture starts again");
            let _ = tell.send(change).await;
        }
        // Dropping the sender would read as a second change.
        std::future::pending::<()>().await
    });
    told
}

#[cfg(test)]
mod tests {
    use super::*;

    fn monitor(name: &str, x: i64, y: i64) -> Monitor {
        Monitor { name: name.into(), x, y, width: 1920, height: 1080, transform: "normal".into(), scale: 1.0, label: String::new() }
    }

    /// Screens that are lit from the given look on (never: 99); how often they were asked to wake, and the result.
    async fn woken(lit_after: u32, answers: bool) -> (u32, bool) {
        let (looks, wakes) = (std::cell::Cell::new(0), std::cell::Cell::new(0));
        let lit = || {
            looks.set(looks.get() + 1);
            std::future::ready(Some(looks.get() > lit_after))
        };
        let wake = || {
            wakes.set(wakes.get() + 1);
            std::future::ready(answers)
        };
        let result = wake_with(lit, wake, Duration::from_millis(350)).await;
        (wakes.get(), result)
    }

    #[tokio::test]
    async fn sleeping_screens_are_woken_before_the_capture_starts() {
        assert_eq!(woken(0, true).await, (0, true), "lit screens are left alone");
        assert_eq!(woken(2, true).await, (1, true), "waits until one is on");
        assert_eq!(woken(99, true).await, (1, false), "never for ever");
        assert_eq!(woken(99, false).await, (1, false), "a compositor without the request");
    }

    #[tokio::test]
    async fn a_compositor_that_answers_late_is_not_a_sleeping_screen() {
        let woke = std::cell::Cell::new(false);
        let wake = || {
            woke.set(true);
            std::future::ready(true)
        };
        assert!(!wake_with(|| std::future::ready(None), wake, Duration::from_millis(250)).await);
        let looks = std::cell::Cell::new(0);
        let late = || {
            looks.set(looks.get() + 1);
            std::future::ready((looks.get() > 2).then_some(true))
        };
        assert!(wake_with(late, wake, Duration::from_millis(900)).await, "lit, once it answers");
        assert!(!woke.get(), "neither locked nor woken");
    }

    #[test]
    fn the_lock_that_follows_the_screens_comes_before_they_wake() {
        let timers = "# Written by AppMageOS\ntimeout 270 'brightnessctl g'\ntimeout 305 'systemctl --user start os-shell-lock.service'\nidlehint 300\n";
        assert!(locks_after_screens(Ok(timers.into())));
        assert!(!locks_after_screens(Ok("timeout 270 'brightnessctl g'\nidlehint 300\n".into())), "turned off in Settings");
        assert!(!locks_after_screens(Err(std::io::ErrorKind::NotFound.into())), "no timers");
        assert!(locks_after_screens(Err(std::io::ErrorKind::PermissionDenied.into())), "unknown means lock");
    }

    #[test]
    fn the_main_monitor_is_shown_not_the_first_in_the_list() {
        let desk = [monitor("HDMI-A-1", -1920, 0), monitor("DP-2", 1366, 0), monitor("eDP-1", 0, 0)];
        assert_eq!(main_monitor(&desk, None).unwrap().name, "eDP-1");
        assert_eq!(main_monitor(&desk, Some("DP-2")).unwrap().name, "DP-2");
        assert_eq!(main_monitor(&desk, Some("DP-9")).unwrap().name, "eDP-1");
        assert_eq!(main_monitor(&desk[..2], None).unwrap().name, "HDMI-A-1");
        assert_eq!(main_monitor(&[monitor("HEADLESS-1", 0, 0), monitor("DP-1", 10, 0)], None).unwrap().name, "DP-1");
        assert!(main_monitor(&[], Some("DP-2")).is_none());
    }

    #[test]
    fn reads_what_wlr_randr_says() {
        let json = serde_json::json!([
            { "name": "eDP-1", "enabled": false, "modes": [] },
            { "name": "DP-1", "enabled": true, "position": { "x": -1080, "y": 20 }, "transform": "90", "scale": 1.5,
              "modes": [ { "width": 1280, "height": 720, "current": false }, { "width": 1920, "height": 1080, "current": true } ] },
        ]);
        let monitors = parse(&json);
        assert_eq!(monitors.len(), 1);
        assert_eq!((monitors[0].x, monitors[0].y, monitors[0].width, monitors[0].height), (-1080, 20, 1920, 1080));
        assert_eq!(monitors[0].picture_size(), (1080, 1920));
        assert_eq!(monitor("DP-2", 0, 0).picture_size(), (1920, 1080));
        assert_eq!(monitors[0].layout_size(), (720, 1280));
        assert!(parse(&serde_json::json!({ "error": "no" })).is_empty());
    }

    #[test]
    fn all_monitors_are_one_picture_by_their_places() {
        let small = Monitor { scale: 1.5, ..monitor("eDP-1", -1280, 100) };
        let desk = [small, monitor("DP-1", 0, 0)];
        assert_eq!(together(&desk), ((3200, 1080), vec![(0, 100, 1280, 720), (1280, 0, 1920, 1080)]));
        // Wider than 4K: smaller, and monitors that touch still touch.
        let wide = [monitor("DP-1", 0, 0), monitor("DP-2", 1920, 0), monitor("DP-3", 3840, 0)];
        let (size, places) = together(&wide);
        assert_eq!(size, (3840, 720));
        assert_eq!(places, [(0, 0, 1280, 720), (1280, 0, 1280, 720), (2560, 0, 1280, 720)]);
    }

    #[test]
    fn the_viewer_gets_names_and_places() {
        let json = serde_json::json!([{ "name": "eDP-1", "make": "Unknown", "model": " ", "enabled": true, "scale": 1.5, "width": 1920, "height": 1080 },
            { "name": "DP-1", "make": "Maker", "model": "M27", "enabled": true, "position": { "x": 1280, "y": 0 }, "width": 1920, "height": 1080 }]);
        assert_eq!(describe(&parse(&json), Some("DP-1")), serde_json::json!([
            { "name": "eDP-1", "label": "", "builtIn": true, "x": 0, "y": 0, "width": 1280, "height": 720, "main": false },
            { "name": "DP-1", "label": "Maker M27", "builtIn": false, "x": 1280, "y": 0, "width": 1920, "height": 1080, "main": true },
        ]));
    }

    #[test]
    fn only_the_shown_monitor_matters() {
        let seen = |name: &str, width: i32, transform: i32| Seen { name: name.into(), width, height: 1080, transform };
        let first = seen("DP-1", 1920, 0);
        let judge = |now: &[Seen]| judge("DP-1", Some(&first), now);
        assert_eq!(judge(&[seen("DP-1", 1920, 0)]), None);
        assert_eq!(judge(&[seen("DP-1", 1920, 0), seen("HDMI-A-1", 1366, 1)]), None);
        assert_eq!(judge(&[seen("HDMI-A-1", 1366, 0)]), Some(Change::Unplugged));
        assert_eq!(judge(&[]), Some(Change::Unplugged));
        assert_eq!(judge(&[seen("DP-1", 1920, 1)]), Some(Change::Reshaped));
        assert_eq!(judge(&[seen("DP-1", 1280, 0)]), Some(Change::Reshaped));
    }
}
