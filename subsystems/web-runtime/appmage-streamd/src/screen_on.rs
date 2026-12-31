//! The screen stays on while it is recorded.
//!
//! The compositor owns idle time. This holds one of its idle inhibitors (`idle-inhibit-unstable-v1`), which stops the
//! screen going off, the dimming, the lock and the idle suspend together. The inhibitor belongs to this process's
//! connection, so it ends with the recording however the recording ends.
//!
//! It also turns a screen on that is already off, and tells when the screen goes off anyway (lid, power button): a
//! screen that is off gives no pictures.
use std::sync::mpsc;
use std::time::{Duration, Instant};

use wayland_client::globals::{registry_queue_init, GlobalListContents};
use wayland_client::protocol::{wl_compositor, wl_output, wl_registry, wl_surface};
use wayland_client::{delegate_noop, Connection, Dispatch, EventQueue, Proxy, QueueHandle, WEnum};
use wayland_protocols::wp::idle_inhibit::zv1::client::{zwp_idle_inhibit_manager_v1, zwp_idle_inhibitor_v1};
use wayland_protocols_wlr::output_power_management::v1::client::{zwlr_output_power_manager_v1, zwlr_output_power_v1};

/// How long a screen may take to come on.
const LIGHT_WITHIN: Duration = Duration::from_secs(4);

struct Screen {
    global: u32,
    output: wl_output::WlOutput,
    power: Option<zwlr_output_power_v1::ZwlrOutputPowerV1>,
    name: Option<String>,
    /// None: the compositor doesn't say.
    on: Option<bool>,
}

struct Screens {
    /// The one recorded; None: any.
    wanted: Option<String>,
    manager: Option<zwlr_output_power_manager_v1::ZwlrOutputPowerManagerV1>,
    list: Vec<Screen>,
}

impl Screens {
    fn recorded(&self) -> impl Iterator<Item = &Screen> {
        self.list.iter().filter(|screen| match (&self.wanted, &screen.name) {
            (Some(wanted), Some(name)) => wanted == name,
            _ => true,
        })
    }

    /// Whether there is a picture to record. A screen that is gone (a closed lid) has none.
    fn lit(&self) -> bool {
        self.recorded().any(|screen| screen.on != Some(false))
    }

    fn turn_on(&self) {
        for screen in self.recorded().filter(|screen| screen.on == Some(false)) {
            if let Some(power) = &screen.power {
                power.set_mode(zwlr_output_power_v1::Mode::On);
            }
        }
    }

    fn add(&mut self, registry: &wl_registry::WlRegistry, global: u32, version: u32, handle: &QueueHandle<Self>) {
        let output: wl_output::WlOutput = registry.bind(global, version.min(4), handle, ());
        let power = self.manager.as_ref().map(|manager| manager.get_output_power(&output, handle, ()));
        self.list.push(Screen { global, output, power, name: None, on: None });
    }
}

impl Dispatch<wl_registry::WlRegistry, GlobalListContents> for Screens {
    fn event(state: &mut Self, registry: &wl_registry::WlRegistry, event: wl_registry::Event, _: &GlobalListContents,
        _: &Connection, handle: &QueueHandle<Self>) {
        match event {
            wl_registry::Event::Global { name, interface, version } if interface == wl_output::WlOutput::interface().name => {
                state.add(registry, name, version, handle)
            }
            wl_registry::Event::GlobalRemove { name } => state.list.retain(|screen| screen.global != name),
            _ => {}
        }
    }
}

impl Dispatch<wl_output::WlOutput, ()> for Screens {
    fn event(state: &mut Self, output: &wl_output::WlOutput, event: wl_output::Event, _: &(), _: &Connection, _: &QueueHandle<Self>) {
        if let wl_output::Event::Name { name } = event {
            if let Some(screen) = state.list.iter_mut().find(|screen| &screen.output == output) {
                screen.name = Some(name);
            }
        }
    }
}

impl Dispatch<zwlr_output_power_v1::ZwlrOutputPowerV1, ()> for Screens {
    fn event(state: &mut Self, power: &zwlr_output_power_v1::ZwlrOutputPowerV1, event: zwlr_output_power_v1::Event, _: &(),
        _: &Connection, _: &QueueHandle<Self>) {
        let Some(screen) = state.list.iter_mut().find(|screen| screen.power.as_ref() == Some(power)) else { return };
        match event {
            zwlr_output_power_v1::Event::Mode { mode: WEnum::Value(mode) } => screen.on = Some(mode == zwlr_output_power_v1::Mode::On),
            zwlr_output_power_v1::Event::Failed => {
                power.destroy();
                screen.power = None;
                screen.on = None;
            }
            _ => {}
        }
    }
}

delegate_noop!(Screens: ignore wl_compositor::WlCompositor);
delegate_noop!(Screens: ignore wl_surface::WlSurface);
delegate_noop!(Screens: ignore zwp_idle_inhibit_manager_v1::ZwpIdleInhibitManagerV1);
delegate_noop!(Screens: ignore zwp_idle_inhibitor_v1::ZwpIdleInhibitorV1);
delegate_noop!(Screens: ignore zwlr_output_power_manager_v1::ZwlrOutputPowerManagerV1);

/// Holds the inhibitor and turns the screen on; the queue then only has to be read.
fn hold(connection: &Connection, wanted: Option<String>) -> Result<(EventQueue<Screens>, Screens), String> {
    let (globals, mut queue) = registry_queue_init::<Screens>(connection).map_err(|error| error.to_string())?;
    let handle = queue.handle();
    let compositor: wl_compositor::WlCompositor = globals.bind(&handle, 1..=4, ()).map_err(|error| error.to_string())?;
    let inhibitors: zwp_idle_inhibit_manager_v1::ZwpIdleInhibitManagerV1 =
        globals.bind(&handle, 1..=1, ()).map_err(|error| error.to_string())?;
    // Wayfire counts an inhibitor whether its surface shows anything or not; this one never does.
    inhibitors.create_inhibitor(&compositor.create_surface(&handle, ()), &handle, ());

    let mut screens = Screens { wanted, manager: globals.bind(&handle, 1..=1, ()).ok(), list: Vec::new() };
    for global in globals.contents().clone_list() {
        if global.interface == wl_output::WlOutput::interface().name {
            screens.add(globals.registry(), global.name, global.version, &handle);
        }
    }
    // The first answer brings the names and which screens are on.
    queue.roundtrip(&mut screens).map_err(|error| error.to_string())?;
    if !screens.lit() {
        screens.turn_on();
        let asked = Instant::now();
        while !screens.lit() && asked.elapsed() < LIGHT_WITHIN {
            std::thread::sleep(Duration::from_millis(50));
            queue.roundtrip(&mut screens).map_err(|error| error.to_string())?;
        }
    }
    Ok((queue, screens))
}

/// Keeps the screen on until this process ends. The answer says whether there is a picture to record; `told` hears each
/// later change. `wanted` is the recorded monitor's name, None for any.
pub fn keep_on(connection: Connection, wanted: Option<String>, told: impl Fn(bool) + Send + 'static) -> Result<bool, String> {
    let (ready, answer) = mpsc::channel();
    std::thread::spawn(move || {
        let (mut queue, mut screens) = match hold(&connection, wanted) {
            Ok(held) => held,
            Err(error) => return drop(ready.send(Err(error))),
        };
        let mut lit = screens.lit();
        let _ = ready.send(Ok(lit));
        while queue.blocking_dispatch(&mut screens).is_ok() {
            if screens.lit() != lit {
                lit = !lit;
                told(lit);
            }
        }
        tracing::warn!("the compositor is gone; the screen is no longer kept on");
    });
    // The compositor answers at once or is stuck; a recording doesn't wait for it longer than a screen needs.
    answer.recv_timeout(LIGHT_WITHIN + Duration::from_secs(2)).unwrap_or_else(|_| Err("the compositor did not answer".into()))
}

#[cfg(test)]
#[path = "screen_on_tests.rs"]
mod tests;
