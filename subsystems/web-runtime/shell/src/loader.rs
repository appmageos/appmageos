use gtk4::prelude::*;
use gtk4::{Align, Box as GtkBox, Button, Label, Orientation, Overlay, Picture, Spinner};
use webkit6::prelude::*;
use webkit6::WebView;

pub const WATERMARK_PATH: &str = "/usr/share/plymouth/themes/appmage/watermark.png";
pub const WATERMARK_WIDTH: i32 = 350;
pub const WATERMARK_HEIGHT: i32 = 80;

/// Unified native GTK loader overlay used by both Login (Greeter) and Desktop modes.
///
/// Matches Plymouth's spatial geometry exactly:
/// - Pure black background (#000000)
/// - 48px spinner centered horizontally at Y = 70%
/// - Status label directly beneath the spinner
/// - Watermark logo (350x80) anchored horizontally centered at bottom Y ≈ 94-95% (5% bottom margin)
/// - Statically layered in a GTK Overlay so widget margins never compete or squish each other.
#[derive(Clone)]
pub struct ShellLoader {
    pub container: Overlay,
    pub spinner: Spinner,
    pub label: Label,
    pub logo: Picture,
    pub action_box: GtkBox,
}

impl ShellLoader {
    pub fn new(status_text: &str, screen_height: i32) -> Self {
        let container = Overlay::new();
        container.set_halign(Align::Fill);
        container.set_valign(Align::Fill);
        container.add_css_class("os-desktop-window");

        // 1. Base black background
        let bg_box = GtkBox::new(Orientation::Vertical, 0);
        bg_box.set_halign(Align::Fill);
        bg_box.set_valign(Align::Fill);
        bg_box.add_css_class("os-desktop-window");
        container.set_child(Some(&bg_box));

        // 2. Spinner + Label layer: centered horizontally at Y = 70%
        let spinner_box = GtkBox::new(Orientation::Vertical, 16);

        let spinner = Spinner::new();
        spinner.set_halign(Align::Center);
        spinner.set_size_request(48, 48);
        spinner.start();

        let label = Label::new(Some(status_text));
        label.set_halign(Align::Center);
        label.set_wrap(true);
        label.set_justify(gtk4::Justification::Center);
        label.add_css_class("appmage-desktop-loader-label");

        // Error action buttons (Reboot / Shutdown) shown only on timeout/failure
        let action_box = GtkBox::new(Orientation::Horizontal, 12);
        action_box.set_halign(Align::Center);
        action_box.set_visible(false);

        let reboot_btn = Button::with_label("Reboot");
        reboot_btn.add_css_class("destructive-action");
        reboot_btn.connect_clicked(|_| {
            println!("[ShellLoader] Reboot triggered.");
            let _ = std::process::Command::new("systemctl").arg("reboot").spawn();
        });

        let shutdown_btn = Button::with_label("Shutdown");
        shutdown_btn.connect_clicked(|_| {
            println!("[ShellLoader] Shutdown triggered.");
            let _ = std::process::Command::new("systemctl").arg("poweroff").spawn();
        });

        action_box.append(&reboot_btn);
        action_box.append(&shutdown_btn);

        spinner_box.append(&spinner);
        spinner_box.append(&label);
        spinner_box.append(&action_box);
        container.add_overlay(&spinner_box);

        // 3. Logo layer: anchored at bottom center with 5% bottom margin (Y ≈ 94-95%)
        let logo_box = GtkBox::new(Orientation::Vertical, 0);

        let logo = Picture::for_filename(WATERMARK_PATH);
        logo.set_can_shrink(false);
        logo.set_size_request(WATERMARK_WIDTH, WATERMARK_HEIGHT);
        logo.set_halign(Align::Center);
        logo.set_valign(Align::Center);

        logo_box.append(&logo);
        container.add_overlay(&logo_box);

        // Placed from the height the window has now, at every layout. The height known when the
        // loader is made can be that of another scale: at 1080 lines with 125 % the page has 864,
        // and margins counted from 1080 put the text on the logo.
        let placed_logo = logo_box.clone();
        container.connect_get_child_position(move |overlay, child| {
            let (width, height) = (overlay.width(), overlay.height());
            let natural = |widget: &gtk4::Widget| {
                let wide = widget.measure(Orientation::Horizontal, -1).1.min(width.max(1));
                (wide, widget.measure(Orientation::Vertical, wide).1)
            };
            let (wide, high) = natural(child);
            let logo_high = natural(placed_logo.upcast_ref()).1;
            let is_logo = child == placed_logo.upcast_ref::<gtk4::Widget>();
            let (spinner_top, logo_top) = layer_tops(height, if is_logo { 0 } else { high }, logo_high);
            Some(gtk4::gdk::Rectangle::new(
                (width - wide) / 2,
                if is_logo { logo_top } else { spinner_top },
                wide,
                high,
            ))
        });

        // The layers above are positioned from the window's allocation, and a
        // layer-shell window's first frames can be laid out before the
        // compositor's configure gives it the full output size. Drawn then,
        // the spinner and watermark flash in a corner and jump to the centre.
        // On a fractionally scaled output (e.g. 125%) GTK 4.24 makes its first
        // commit at the integer scale (2) before the fractional scale arrives,
        // and Wayfire 0.11 keeps presenting the following 1.25x buffers as if
        // they were 2x for ~200 ms: the whole loader shows small and up-left,
        // then snaps into place. GTK's own scale is already correct by then,
        // so nothing in-process can see it. Keep the layers invisible (the
        // black base still paints) until the allocation reaches the screen
        // height and the surface has sat at its monitor's scale for 300 ms,
        // with a fallback so a misreported size or scale can never hide the
        // loader for good.
        spinner_box.set_opacity(0.0);
        logo_box.set_opacity(0.0);
        // Polled on a GLib timer, not the frame clock: with these layers
        // hidden nothing redraws, so the frame clock stalls and a tick
        // callback never reaches its fallback (seen live: a black screen for
        // the whole 4-6 s login).
        let started = std::time::Instant::now();
        let settled_since = std::cell::Cell::new(None::<std::time::Instant>);
        let layers = (spinner_box.clone(), logo_box.clone());
        let watched = container.clone();
        gtk4::glib::timeout_add_local(std::time::Duration::from_millis(50), move || {
            let now = std::time::Instant::now();
            let scale_matches = watched
                .native()
                .and_then(|native| native.surface())
                .map(|surface| {
                    let monitor = surface.display().monitor_at_surface(&surface);
                    monitor.map_or(true, |m| (m.scale() - surface.scale()).abs() < 0.01)
                })
                .unwrap_or(false);
            let settled = scale_matches && watched.height() > 0;
            if !settled {
                settled_since.set(None);
            }
            let since = match (settled, settled_since.get()) {
                (true, Some(at)) => at,
                (true, None) => {
                    settled_since.set(Some(now));
                    now
                }
                (false, _) => now,
            };
            let us = |d: std::time::Duration| d.as_micros() as i64;
            if !loader_reveal_ready(watched.height(), screen_height, us(now - since), us(now - started)) {
                return gtk4::glib::ControlFlow::Continue;
            }
            println!(
                "[ShellLoader] Revealed after {} ms (height {}, scale settled: {}).",
                (now - started).as_millis(), watched.height(), settled
            );
            layers.0.set_opacity(1.0);
            layers.1.set_opacity(1.0);
            gtk4::glib::ControlFlow::Break
        });

        Self {
            container,
            spinner,
            label,
            logo,
            action_box,
        }
    }

    pub fn set_visible(&self, visible: bool) {
        self.container.set_visible(visible);
    }

    pub fn show(&self) {
        self.spinner.set_visible(true);
        self.spinner.start();
        self.action_box.set_visible(false);
        self.container.set_visible(true);
    }

    pub fn hide(&self) {
        self.container.set_visible(false);
    }

    pub fn set_message(&self, msg: &str) {
        self.label.set_label(msg);
    }

    pub fn set_error(&self, err: &str) {
        self.spinner.stop();
        self.spinner.set_visible(false);
        self.label.set_label(err);
        self.action_box.set_visible(true);
        self.container.set_visible(true);
    }
}

/// Reveal the loader once its allocation is (nearly) the full screen height
/// and the surface has been at its monitor's scale for `SCALE_SETTLE_US`, or
/// after `REVEAL_FALLBACK_US` once it has any height at all. Times are frame-clock µs.
const SCALE_SETTLE_US: i64 = 300_000;
const REVEAL_FALLBACK_US: i64 = 1_200_000;

fn loader_reveal_ready(allocated_height: i32, screen_height: i32, settled_us: i64, elapsed_us: i64) -> bool {
    let full = allocated_height > 0 && allocated_height * 10 >= screen_height.max(1) * 9;
    (full && settled_us >= SCALE_SETTLE_US) || (allocated_height > 0 && elapsed_us >= REVEAL_FALLBACK_US)
}

/// The top edges of the spinner layer (its spinner centred at 70 % of the height) and of the logo
/// (5 % above the bottom). The spinner layer moves up when it would reach into the logo.
fn layer_tops(height: i32, spinner_layer_height: i32, logo_height: i32) -> (i32, i32) {
    let logo_top = (height - (height / 20).max(25) - logo_height).max(0);
    let wanted = (height * 7 / 10 - 24).max(100);
    (wanted.min(logo_top - LAYER_GAP - spinner_layer_height).max(0), logo_top)
}

const LAYER_GAP: i32 = 16;

#[cfg(test)]
mod reveal_tests {
    use super::{layer_tops, loader_reveal_ready, LAYER_GAP, WATERMARK_HEIGHT};

    #[test]
    fn waits_for_full_height() {
        assert!(!loader_reveal_ready(0, 1080, 400_000, 400_000));
        assert!(!loader_reveal_ready(480, 1080, 400_000, 400_000));
        assert!(loader_reveal_ready(1000, 1080, 400_000, 400_000));
    }

    #[test]
    fn waits_for_the_scale_to_settle() {
        // Full size and at the monitor's scale, but only just: Wayfire may
        // still present the buffers at the old integer scale.
        assert!(!loader_reveal_ready(864, 864, 0, 100_000));
        assert!(!loader_reveal_ready(864, 864, 200_000, 300_000));
        assert!(loader_reveal_ready(864, 864, 300_000, 400_000));
    }

    #[test]
    fn falls_back_after_timeout() {
        assert!(loader_reveal_ready(480, 1080, 0, 1_200_000));
    }

    #[test]
    fn never_shows_layers_that_have_no_place_yet() {
        assert!(!loader_reveal_ready(0, 1080, 0, 3_052_000));
    }

    #[test]
    fn the_text_never_reaches_the_logo() {
        // 1080 lines at 100, 125, 140 and 150 %, 2160 at 200 %; with one line of text, and with the
        // two lines and buttons of an error.
        for height in [1080, 864, 768, 720, 1080 * 2 / 2] {
            for layer in [84, 150] {
                let (spinner, logo) = layer_tops(height, layer, WATERMARK_HEIGHT);
                assert!(spinner + layer + LAYER_GAP <= logo, "{height}: {spinner} + {layer} reaches {logo}");
                assert!(logo + WATERMARK_HEIGHT <= height);
            }
        }
        assert_eq!(layer_tops(1080, 84, WATERMARK_HEIGHT), (732, 946));
    }
}

/// Polls backend server until ready, then navigates WebView directly to target URL.
/// Eliminates dead HTML loaders, double-spinners, and WebKit-side splash pages.
pub fn wait_and_load_url(
    webview: &WebView,
    loader: &ShellLoader,
    target_url: &'static str,
    health_url: &'static str,
    is_greeter: bool,
) {
    let wv = webview.clone();
    let ldr = loader.clone();
    gtk4::glib::MainContext::default().spawn_local(async move {
        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_millis(800))
            .build()
            .unwrap_or_default();

        let max_attempts = if is_greeter { 100 } else { 120 };
        let poll_interval = std::time::Duration::from_millis(if is_greeter { 500 } else { 200 });

        for attempt in 1..=max_attempts {
            if let Ok(resp) = client.get(health_url).send().await {
                if resp.status().is_success() {
                    println!("[ShellLoader] Service ready at {target_url} (attempt {attempt}). Navigating.");
                    wv.load_uri(target_url);
                    return;
                }
            }

            tokio::time::sleep(poll_interval).await;
        }

        eprintln!("[ShellLoader] Timeout waiting for {target_url} after {max_attempts} attempts.");
        ldr.set_error(if is_greeter {
            "The login service failed to respond in time."
        } else {
            "Startup timeout waiting for desktop session. Please restart system."
        });
    });
}
