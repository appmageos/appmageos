//! Against a small compositor of our own: one that knows outputs, their power and idle inhibitors.
use super::keep_on;
use std::os::unix::net::UnixStream;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

use wayland_client::Connection;
use wayland_protocols::wp::idle_inhibit::zv1::server::{zwp_idle_inhibit_manager_v1 as manager, zwp_idle_inhibitor_v1 as inhibitor};
use wayland_protocols_wlr::output_power_management::v1::server::{zwlr_output_power_manager_v1 as power_manager, zwlr_output_power_v1 as power};
use wayland_server::backend::{ClientData, ClientId};
use wayland_server::protocol::{wl_compositor, wl_output, wl_region, wl_surface};
use wayland_server::{Client, DataInit, Dispatch, Display, DisplayHandle, GlobalDispatch, New, Resource};

#[derive(Default)]
struct Desk {
    held: Arc<AtomicUsize>,
    /// name, on, may be turned on
    screens: Arc<Mutex<Vec<(String, bool, bool)>>>,
    powers: Vec<(String, power::ZwlrOutputPowerV1)>,
}

struct Nothing;
impl ClientData for Nothing {}

fn mode(on: bool) -> power::Mode {
    if on { power::Mode::On } else { power::Mode::Off }
}

macro_rules! global {
    ($interface:ty, $data:ty, |$state:ident, $resource:ident, $global:ident| $then:expr) => {
        impl GlobalDispatch<$interface, $data> for Desk {
            fn bind($state: &mut Self, _: &DisplayHandle, _: &Client, new: New<$interface>, $global: &$data, init: &mut DataInit<'_, Self>) {
                let $resource = init.init(new, Default::default());
                $then;
            }
        }
    };
}
global!(wl_compositor::WlCompositor, (), |_state, _resource, _global| ());
global!(manager::ZwpIdleInhibitManagerV1, (), |_state, _resource, _global| ());
global!(power_manager::ZwlrOutputPowerManagerV1, (), |_state, _resource, _global| ());

impl GlobalDispatch<wl_output::WlOutput, String> for Desk {
    fn bind(_: &mut Self, _: &DisplayHandle, _: &Client, new: New<wl_output::WlOutput>, name: &String, init: &mut DataInit<'_, Self>) {
        init.init(new, name.clone()).name(name.clone());
    }
}

impl Dispatch<wl_compositor::WlCompositor, ()> for Desk {
    fn request(_: &mut Self, _: &Client, _: &wl_compositor::WlCompositor, request: wl_compositor::Request, _: &(), _: &DisplayHandle, init: &mut DataInit<'_, Self>) {
        match request {
            wl_compositor::Request::CreateSurface { id } => { init.init(id, ()); }
            wl_compositor::Request::CreateRegion { id } => { init.init(id, ()); }
            _ => {}
        }
    }
}
macro_rules! silent {
    ($interface:ty, $request:ty, $data:ty) => {
        impl Dispatch<$interface, $data> for Desk {
            fn request(_: &mut Self, _: &Client, _: &$interface, _: $request, _: &$data, _: &DisplayHandle, _: &mut DataInit<'_, Self>) {}
        }
    };
}
silent!(wl_surface::WlSurface, wl_surface::Request, ());
silent!(wl_region::WlRegion, wl_region::Request, ());
silent!(wl_output::WlOutput, wl_output::Request, String);

impl Dispatch<manager::ZwpIdleInhibitManagerV1, ()> for Desk {
    fn request(state: &mut Self, _: &Client, _: &manager::ZwpIdleInhibitManagerV1, request: manager::Request, _: &(), _: &DisplayHandle, init: &mut DataInit<'_, Self>) {
        if let manager::Request::CreateInhibitor { id, .. } = request {
            init.init(id, ());
            state.held.fetch_add(1, Ordering::SeqCst);
        }
    }
}
impl Dispatch<inhibitor::ZwpIdleInhibitorV1, ()> for Desk {
    fn request(_: &mut Self, _: &Client, _: &inhibitor::ZwpIdleInhibitorV1, _: inhibitor::Request, _: &(), _: &DisplayHandle, _: &mut DataInit<'_, Self>) {}
    fn destroyed(state: &mut Self, _: ClientId, _: &inhibitor::ZwpIdleInhibitorV1, _: &()) {
        state.held.fetch_sub(1, Ordering::SeqCst);
    }
}
impl Dispatch<power_manager::ZwlrOutputPowerManagerV1, ()> for Desk {
    fn request(state: &mut Self, _: &Client, _: &power_manager::ZwlrOutputPowerManagerV1, request: power_manager::Request, _: &(), _: &DisplayHandle, init: &mut DataInit<'_, Self>) {
        if let power_manager::Request::GetOutputPower { id, output } = request {
            let name = output.data::<String>().unwrap().clone();
            let made = init.init(id, name.clone());
            let on = state.screens.lock().unwrap().iter().find(|screen| screen.0 == name).is_some_and(|screen| screen.1);
            made.mode(mode(on));
            state.powers.push((name, made));
        }
    }
}
impl Dispatch<power::ZwlrOutputPowerV1, String> for Desk {
    fn request(state: &mut Self, _: &Client, made: &power::ZwlrOutputPowerV1, request: power::Request, name: &String, _: &DisplayHandle, _: &mut DataInit<'_, Self>) {
        if let power::Request::SetMode { mode: wanted } = request {
            let on = matches!(wanted.into_result(), Ok(power::Mode::On));
            let mut screens = state.screens.lock().unwrap();
            let screen = screens.iter_mut().find(|screen| &screen.0 == name).unwrap();
            if screen.2 {
                screen.1 = on;
                made.mode(mode(on));
            }
        }
    }
}

struct Desktop {
    held: Arc<AtomicUsize>,
    screens: Arc<Mutex<Vec<(String, bool, bool)>>>,
    switch: mpsc::Sender<(String, bool)>,
    socket: Option<UnixStream>,
    /// Closes the recorder's side, as the end of its process does.
    hang_up: UnixStream,
}

fn desktop(screens: &[(&str, bool, bool)]) -> Desktop {
    let (theirs, ours) = UnixStream::pair().unwrap();
    let (switch, switched) = mpsc::channel::<(String, bool)>();
    let desk = Desk { screens: Arc::new(Mutex::new(screens.iter().map(|s| (s.0.to_string(), s.1, s.2)).collect())), ..Desk::default() };
    let made = Desktop { held: desk.held.clone(), screens: desk.screens.clone(), switch, hang_up: theirs.try_clone().unwrap(), socket: Some(theirs) };
    std::thread::spawn(move || {
        let mut desk = desk;
        let mut display = Display::<Desk>::new().unwrap();
        let mut handle = display.handle();
        handle.create_global::<Desk, wl_compositor::WlCompositor, ()>(4, ());
        handle.create_global::<Desk, manager::ZwpIdleInhibitManagerV1, ()>(1, ());
        handle.create_global::<Desk, power_manager::ZwlrOutputPowerManagerV1, ()>(1, ());
        let mut outputs: Vec<_> = desk.screens.lock().unwrap().iter()
            .map(|screen| (screen.0.clone(), handle.create_global::<Desk, wl_output::WlOutput, String>(4, screen.0.clone()))).collect();
        handle.insert_client(ours, Arc::new(Nothing)).unwrap();
        loop {
            while let Ok((name, on)) = switched.try_recv() {
                if let Some(gone) = name.strip_prefix('-') {
                    let at = outputs.iter().position(|output| output.0 == gone).unwrap();
                    handle.remove_global::<Desk>(outputs.remove(at).1);
                    continue;
                }
                for (_, made) in desk.powers.iter().filter(|made| made.0 == name && made.1.is_alive()) {
                    made.mode(mode(on));
                }
            }
            display.dispatch_clients(&mut desk).unwrap();
            display.flush_clients().unwrap();
            std::thread::sleep(Duration::from_millis(5));
        }
    });
    made
}

fn until(mut done: impl FnMut() -> bool) -> bool {
    let began = Instant::now();
    while began.elapsed() < Duration::from_secs(5) {
        if done() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    false
}

impl Desktop {
    fn keep_on(&mut self, wanted: Option<&str>) -> (Result<bool, String>, mpsc::Receiver<bool>) {
        let (tell, told) = mpsc::channel();
        let connection = Connection::from_socket(self.socket.take().unwrap()).unwrap();
        (keep_on(connection, wanted.map(str::to_string), move |on| drop(tell.send(on))), told)
    }
}

#[test]
fn idle_time_stands_still_until_the_recorder_is_gone_however_it_ends() {
    let mut desktop = desktop(&[("eDP-1", true, true)]);
    assert_eq!(desktop.keep_on(None).0, Ok(true));
    assert!(until(|| desktop.held.load(Ordering::SeqCst) == 1), "the inhibitor is held");
    desktop.hang_up.shutdown(std::net::Shutdown::Both).unwrap();
    assert!(until(|| desktop.held.load(Ordering::SeqCst) == 0), "and ends with the connection, with no request to end it");
}

#[test]
fn a_dark_screen_comes_on_and_only_the_recorded_one() {
    let mut desktop = desktop(&[("eDP-1", false, true), ("HDMI-A-1", false, true)]);
    assert_eq!(desktop.keep_on(Some("HDMI-A-1")).0, Ok(true));
    let screens = desktop.screens.lock().unwrap();
    assert_eq!((screens[0].1, screens[1].1), (false, true));
}

#[test]
fn a_screen_that_stays_dark_is_no_picture() {
    assert_eq!(desktop(&[("eDP-1", false, false)]).keep_on(None).0, Ok(false));
}

#[test]
fn a_screen_that_goes_off_or_away_is_told_once_each_way() {
    let mut desktop = desktop(&[("eDP-1", true, true), ("HDMI-A-1", true, true)]);
    let (lit, told) = desktop.keep_on(Some("eDP-1"));
    assert_eq!(lit, Ok(true));
    let wait = Duration::from_secs(5);
    desktop.switch.send(("HDMI-A-1".into(), false)).unwrap(); // not the recorded one: nothing is told
    desktop.switch.send(("eDP-1".into(), false)).unwrap();
    assert_eq!(told.recv_timeout(wait), Ok(false));
    desktop.switch.send(("eDP-1".into(), true)).unwrap();
    assert_eq!(told.recv_timeout(wait), Ok(true));
    desktop.switch.send(("-eDP-1".into(), false)).unwrap(); // a closed lid takes the screen away
    assert_eq!(told.recv_timeout(wait), Ok(false));
}
