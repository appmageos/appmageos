//! What a web view may do, by what it is for. Every view the shell makes is given one profile here, and WebKit
//! settings are set nowhere else, so nothing is on because a view was made in a hurry.
//!
//! | profile    | shows                                    | developer tools  | asks for camera, place, ... |
//! |------------|------------------------------------------|------------------|-----------------------------|
//! | System     | desktop, panels, our own apps            | development image | allowed                    |
//! | SignIn     | the sign-in and the lock screen          | never            | refused                     |
//! | Dialog     | an OS dialog (the shell's own text)      | never            | refused                     |
//! | Experience | an Experience                            | development image | the person decides         |
//! | Installed  | an app from the store or a file          | development image | the person decides         |
//! | WebApp     | a site in a window of its own            | development image | the person decides         |
//! | Tab        | any site                                 | yes: the Browser's own menu opens them | the person decides |
//!
//! No profile reads files by address.

use webkit6::prelude::*;
use webkit6::{Settings, WebView};

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Profile {
    System,
    SignIn,
    Dialog,
    Experience,
    Installed,
    WebApp,
    Tab,
}

pub const DEV_MARKER: &str = "/usr/lib/appmage/development-mode";

fn development_image() -> bool {
    std::path::Path::new(DEV_MARKER).is_file()
}

impl Profile {
    /// A site in a window of its own: an installed app's page, or a web app's.
    pub fn of_site(installed: bool) -> Self {
        if installed { Self::Installed } else { Self::WebApp }
    }

    fn developer_tools(self, development: bool) -> bool {
        match self {
            Self::SignIn | Self::Dialog => false,
            Self::Tab => true,
            Self::System | Self::Experience | Self::Installed | Self::WebApp => development,
        }
    }

    /// What the page writes to its console, in the session's log. A site in the Browser never
    /// writes there, on no image: its lines would say where the person has been.
    fn console_in_log(self, development: bool) -> bool {
        match self {
            Self::System | Self::SignIn | Self::Dialog | Self::Experience => true,
            Self::Installed | Self::WebApp => development,
            Self::Tab => false,
        }
    }

    /// The answer the shell gives by itself; None where site_permissions.rs or the Browser asks the person.
    pub fn permission(self) -> Option<bool> {
        match self {
            Self::System => Some(true),
            Self::SignIn | Self::Dialog => Some(false),
            Self::Experience | Self::Installed | Self::WebApp | Self::Tab => None,
        }
    }
}

/// Gives a view its profile. Safe to do twice: a view prepared early gets its settings before its page process starts.
pub fn apply(webview: &WebView, profile: Profile) {
    if let Some(settings) = WebViewExt::settings(webview) {
        apply_settings(&settings, profile);
    }
}

/// For settings that several views share (the Browser's tabs).
pub fn apply_settings(settings: &Settings, profile: Profile) {
    let development = development_image();
    settings.set_allow_file_access_from_file_urls(false);
    settings.set_allow_universal_access_from_file_urls(false);
    settings.set_enable_developer_extras(profile.developer_tools(development));
    settings.set_enable_write_console_messages_to_stdout(profile.console_in_log(development));
    match profile {
        Profile::System | Profile::SignIn | Profile::Experience => {
            settings.set_hardware_acceleration_policy(webkit6::HardwareAccelerationPolicy::Always);
            settings.set_enable_webgl(true);
            settings.set_media_playback_requires_user_gesture(false);
            settings.set_media_playback_allows_inline(true);
            settings.set_enable_webaudio(true);
            settings.set_enable_webrtc(profile != Profile::SignIn);
            settings.set_enable_media_stream(profile != Profile::SignIn);
            // An Experience draws with WebGL. With WebGPU on, WebKit sends all canvas content through its GPU
            // process, which does not start on some hardware: the canvas then shows nothing and reports no error.
            features(settings, &["WebGPU"], profile != Profile::Experience);
        }
        Profile::Dialog => {
            settings.set_hardware_acceleration_policy(webkit6::HardwareAccelerationPolicy::Always);
            settings.set_enable_webgl(false);
            settings.set_enable_webaudio(false);
            settings.set_enable_media(false);
            settings.set_enable_html5_local_storage(false);
        }
        Profile::Installed | Profile::WebApp => {
            settings.set_javascript_can_open_windows_automatically(false);
            settings.set_enable_webgl(true);
            // An installed app's connections would go around its network permission. Camera and microphone
            // (media stream) are separate and asked for (site_permissions.rs).
            settings.set_enable_webrtc(profile == Profile::WebApp);
            settings.set_enable_media_stream(true);
        }
        Profile::Tab => {
            settings.set_hardware_acceleration_policy(webkit6::HardwareAccelerationPolicy::Always);
            settings.set_enable_webgl(true);
            settings.set_enable_page_cache(std::env::var("APPMAGE_BROWSER_PAGE_CACHE").as_deref() != Ok("0"));
            settings.set_enable_dns_prefetching(true);
            settings.set_enable_smooth_scrolling(true);
            settings.set_enable_media(true);
            settings.set_media_playback_allows_inline(true);
            // Hidden tabs: growing timer throttling on top of WebKit's default (tab_lifecycle.rs).
            crate::tab_lifecycle::enable_hidden_page_features(settings);
            // navigator.storage (estimate, persist): WebKit lists them as stable, but this GTK build ships them off,
            // and sites that look for them (offline editors) find nothing.
            features(settings, &["StorageAPI", "StorageAPIEstimate"], true);
        }
    }
}

/// Features WebKit has no setter for, by their identifier (they are listed as development or stable features, so all
/// of them are searched).
pub fn features(settings: &Settings, names: &[&str], on: bool) {
    let Some(all) = Settings::all_features() else { return };
    for feature in (0..all.length()).filter_map(|i| all.get(i)) {
        if feature.identifier().is_some_and(|name| names.contains(&name.as_str())) {
            settings.set_feature_enabled(&feature, on);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_release_image_has_no_developer_tools_outside_the_browser() {
        for profile in [Profile::System, Profile::SignIn, Profile::Dialog, Profile::Experience, Profile::Installed, Profile::WebApp] {
            assert!(!profile.developer_tools(false), "{profile:?}");
        }
        assert!(Profile::System.developer_tools(true));
        for profile in [Profile::SignIn, Profile::Dialog] {
            assert!(!profile.developer_tools(true) && profile.permission() == Some(false), "{profile:?}");
        }
        for profile in [Profile::Experience, Profile::Installed, Profile::WebApp, Profile::Tab] {
            assert_eq!(profile.permission(), None, "{profile:?}: the person is asked");
        }
        assert!(!Profile::Installed.console_in_log(false) && !Profile::Tab.console_in_log(true));
    }
}
