use serde::{Deserialize, Serialize};

/// Negotiated stream source capabilities
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceCapabilities {
    pub video: bool,
    pub audio_out: bool,
    pub audio_in: bool,
    pub keyboard: bool,
    pub pointer: bool,
    pub clipboard: bool,
    pub cursor: bool,
    pub dynamic_resize: bool,
    #[serde(default)]
    pub multi_monitor: bool,
    #[serde(default)]
    pub login: bool,
}

impl Default for SourceCapabilities {
    fn default() -> Self {
        Self {
            video: true,
            audio_out: true,
            audio_in: false,
            keyboard: true,
            pointer: true,
            clipboard: true,
            cursor: false,
            dynamic_resize: true,
            multi_monitor: false,
            login: false,
        }
    }
}

impl SourceCapabilities {
    pub fn shadow_default() -> Self {
        Self {
            video: true,
            audio_out: true,
            audio_in: true, // AppMageOS PipeWire virtual mic enabled
            keyboard: true,
            pointer: true,
            clipboard: true,
            // No cursor metadata channel: the portal capture asks for an embedded cursor
            // (`shadow_capture_request`), so the pointer is painted into the frames even
            // on hardware-cursor machines. xdg-desktop-portal-wlr offers hidden|embedded only.
            cursor: false,
            dynamic_resize: true, // Video scaling to match client viewport up to native output resolution
            multi_monitor: false,
            login: false,
        }
    }

    pub fn private_default() -> Self {
        Self {
            video: true,
            audio_out: true,
            audio_in: true,
            keyboard: true,
            pointer: true,
            clipboard: true,
            cursor: false,
            dynamic_resize: true, // Headless display can resize
            multi_monitor: false,
            login: true,
        }
    }

    /// Pointer and keyboard only (source/input_only.rs).
    pub fn input_only() -> Self {
        Self {
            video: false, audio_out: false, audio_in: false, keyboard: true, pointer: true, clipboard: false,
            cursor: false, dynamic_resize: false, multi_monitor: false, login: false,
        }
    }

    pub fn spice_default() -> Self {
        Self {
            video: true,
            audio_out: true,
            audio_in: true,
            keyboard: true,
            pointer: true,
            clipboard: true,
            // SpiceVmSource does not yet forward SpiceCursorChannel shape data
            // over the WebRTC cursor data channel. Advertising this capability
            // made the browser create a second synthetic cursor while the
            // native browser pointer and guest pointer could also remain
            // visible. Absolute input still uses SPICE client-mouse mode; the
            // browser owns the sole low-latency pointer presentation.
            cursor: false,
            dynamic_resize: false, // VM resolution is owned by guest display
            multi_monitor: false,
            login: false,
        }
    }

    /// Intersects this capability set with another (e.g. client-requested vs source-supported)
    pub fn intersect(&self, other: &SourceCapabilities) -> Self {
        Self {
            video: self.video && other.video,
            audio_out: self.audio_out && other.audio_out,
            audio_in: self.audio_in && other.audio_in,
            keyboard: self.keyboard && other.keyboard,
            pointer: self.pointer && other.pointer,
            clipboard: self.clipboard && other.clipboard,
            cursor: self.cursor && other.cursor,
            dynamic_resize: self.dynamic_resize && other.dynamic_resize,
            multi_monitor: self.multi_monitor && other.multi_monitor,
            login: self.login,
        }
    }
}
