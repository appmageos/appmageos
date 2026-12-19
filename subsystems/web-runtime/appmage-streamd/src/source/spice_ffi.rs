use std::ffi::{c_int, c_uint, c_void};

#[repr(C)]
#[derive(Debug, Default, Clone, Copy)]
pub struct SpiceDisplayPrimary {
    pub format: c_int,
    pub width: c_int,
    pub height: c_int,
    pub stride: c_int,
    pub shmid: c_int,
    pub data: *mut u8,
    pub marked: c_int,
}

#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct SpiceGlScanout {
    pub fd: c_int,
    pub width: u32,
    pub height: u32,
    pub stride: u32,
    pub format: u32,
    pub y0top: c_int,
}

impl Default for SpiceGlScanout {
    fn default() -> Self {
        Self {
            fd: -1,
            width: 0,
            height: 0,
            stride: 0,
            format: 0,
            y0top: 0,
        }
    }
}

#[link(name = "spice-client-glib-2.0")]
extern "C" {
    pub fn g_object_ref(object: *mut c_void) -> *mut c_void;
    pub fn g_object_unref(object: *mut c_void);

    pub fn spice_session_new() -> *mut c_void;
    pub fn spice_session_connect(session: *mut c_void) -> c_int;
    pub fn spice_session_disconnect(session: *mut c_void);

    pub fn spice_channel_connect(channel: *mut c_void) -> c_int;
    pub fn spice_channel_disconnect(channel: *mut c_void, reason: c_int);
    pub fn spice_record_channel_send_data(channel: *mut c_void, data: *const u8, bytes: usize, time: u32);
    pub fn spice_main_channel_request_mouse_mode(channel: *mut c_void, mode: c_int);

    pub fn spice_display_channel_get_primary(
        channel: *mut c_void,
        surface_id: u32,
        primary: *mut SpiceDisplayPrimary,
    ) -> c_int;

    pub fn spice_display_channel_get_gl_scanout(channel: *mut c_void) -> *const SpiceGlScanout;
    pub fn spice_display_channel_gl_draw_done(channel: *mut c_void);

    pub fn spice_inputs_channel_position(
        channel: *mut c_void,
        x: c_int,
        y: c_int,
        display: c_int,
        button_state: c_int,
    );
    pub fn spice_inputs_channel_motion(
        channel: *mut c_void,
        dx: c_int,
        dy: c_int,
        button_state: c_int,
    );
    pub fn spice_inputs_channel_button_press(
        channel: *mut c_void,
        button: c_int,
        button_state: c_int,
    );
    pub fn spice_inputs_channel_button_release(
        channel: *mut c_void,
        button: c_int,
        button_state: c_int,
    );
    pub fn spice_inputs_channel_key_press(channel: *mut c_void, scancode: c_uint);
    pub fn spice_inputs_channel_key_release(channel: *mut c_void, scancode: c_uint);
    pub fn spice_inputs_channel_key_press_and_release(channel: *mut c_void, scancode: c_uint);

    pub fn spice_main_channel_update_display(
        channel: *mut c_void,
        id: c_int,
        x: c_int,
        y: c_int,
        width: c_int,
        height: c_int,
        update: c_int,
    );
}
