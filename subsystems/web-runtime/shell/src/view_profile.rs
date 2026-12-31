//! What a web view may do, by what it is for. Every view the shell makes is given one profile here, and WebKit
//! settings are set nowhere else, so nothing is on because a view was made in a hurry.
//!
//! | profile    | shows                                    | developer tools  | asks for camera, place, ... |
//! |------------|------------------------------------------|------------------|-----------------------------|
//! | System     | desktop, panels, our own apps            | development image | allowed                    |
//! | SignIn     | the sign-in screen                       | never            | refused, but Paste works    |
//! | Lock       | the lock screen                          | never            | refused, the clipboard too  |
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
    Lock,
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
            Self::SignIn | Self::Lock | Self::Dialog => false,
            Self::Tab => true,
            Self::System | Self::Experience | Self::Installed | Self::WebApp => development,
        }
    }

    /// What the page writes to its console, in the session's log. A site in the Browser never
    /// writes there, on no image: its lines would say where the person has been.
    fn console_in_log(self, development: bool) -> bool {
        match self {
            Self::System | Self::SignIn | Self::Lock | Self::Dialog | Self::Experience => true,
            Self::Installed | Self::WebApp => development,
            Self::Tab => false,
        }
    }

    /// The answer the shell gives by itself; None where site_permissions.rs or the Browser asks the person.
    pub fn permission(self) -> Option<bool> {
        match self {
            Self::System => Some(true),
            Self::SignIn | Self::Lock | Self::Dialog => Some(false),
            Self::Experience | Self::Installed | Self::WebApp | Self::Tab => None,
        }
    }

    /// Where Paste in the menu of a text field (EditMenu.js) works although the page may do nothing else: the sign-in
    /// screen, whose session is its own. Never the lock screen: it runs in the locked session, so its clipboard holds
    /// what the owner copied, and somebody else may be standing there.
    pub fn may_read_clipboard(self) -> bool {
        self == Self::SignIn || self.permission() == Some(true)
    }
}

/// Gives a view its profile. Safe to do twice: a view prepared early gets its settings before its page process starts.
pub fn apply(webview: &WebView, profile: Profile) {
    if let Some(settings) = WebViewExt::settings(webview) {
        apply_settings(&settings, profile);
    }
    keep_menu_key(webview);
}

/// The Menu key and Shift+F10 stay with the page. WebKit translates keys with a text field of GTK's inside every view,
/// which nobody sees. That field opened its own menu for these two keys, and the menu took every later key: the page
/// got none until its window was opened again.
///
/// Every view passes here, the Browser's tabs too, so a print that fails is noticed here as well.
pub fn keep_menu_key(webview: &WebView) {
    crate::print_notice::watch(webview);
    let mut child = webview.first_child();
    while let Some(widget) = child {
        if widget.is::<gtk4::TextView>() {
            widget.action_set_enabled("menu.popup", false);
        }
        child = widget.next_sibling();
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
        Profile::System | Profile::SignIn | Profile::Lock | Profile::Experience => {
            settings.set_hardware_acceleration_policy(webkit6::HardwareAccelerationPolicy::Always);
            settings.set_enable_webgl(true);
            settings.set_media_playback_requires_user_gesture(false);
            settings.set_media_playback_allows_inline(true);
            settings.set_enable_webaudio(true);
            // Not for an Experience: such a connection goes around its content policy (AppOrigins.js), which keeps it
            // from other servers. Camera and microphone (media stream) are separate.
            settings.set_enable_webrtc(profile == Profile::System);
            settings.set_enable_media_stream(!matches!(profile, Profile::SignIn | Profile::Lock));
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
        for profile in [Profile::System, Profile::SignIn, Profile::Lock, Profile::Dialog, Profile::Experience, Profile::Installed, Profile::WebApp] {
            assert!(!profile.developer_tools(false), "{profile:?}");
        }
        assert!(Profile::System.developer_tools(true));
        for profile in [Profile::SignIn, Profile::Lock, Profile::Dialog] {
            assert!(!profile.developer_tools(true) && profile.permission() == Some(false), "{profile:?}");
        }
        for profile in [Profile::Experience, Profile::Installed, Profile::WebApp, Profile::Tab] {
            assert_eq!(profile.permission(), None, "{profile:?}: the person is asked");
        }
        assert!(!Profile::Installed.console_in_log(false) && !Profile::Tab.console_in_log(true));
    }

    #[test]
    fn an_experience_goes_without_webrtc() {
        let source = include_str!("view_profile.rs");
        let start = source.find("Profile::System | Profile::SignIn | Profile::Lock | Profile::Experience => {").unwrap();
        let arm = &source[start..start + source[start..].find("Profile::Dialog => {").unwrap()];
        assert!(arm.contains("settings.set_enable_webrtc(profile == Profile::System);"));
        assert_eq!(arm.matches("set_enable_webrtc").count(), 1);
    }

    #[test]
    fn the_lock_screen_may_not_read_the_clipboard() {
        assert!(!Profile::Lock.may_read_clipboard() && Profile::Lock.permission() == Some(false));
        assert!(Profile::SignIn.may_read_clipboard() && !Profile::Dialog.may_read_clipboard());
        let (lock, login) = (include_str!("lock.rs"), include_str!("login.rs"));
        assert!(lock.contains("Profile::Lock)") && !lock.contains("Profile::SignIn") && !lock.contains("connect_permission_request"));
        assert!(login.contains("Profile::SignIn)") && !login.contains("Profile::Lock"));
        assert!(include_str!("bridge.rs").contains("let paste = profile.may_read_clipboard() && request.is::<webkit6::ClipboardPermissionRequest>();"));
    }
}
