//! The camera portal answer for this shell's own web content.
//!
//! Every WebKitWebProcess runs in WebKit's bubblewrap sandbox (60364459). A sandboxed web process
//! cannot open the camera itself: WebKit asks xdg-desktop-portal's Camera portal (`AccessCamera`,
//! then `OpenPipeWireRemote`), and the portal sees the caller as the app named in the sandbox's
//! `.flatpak-info`, which is this process's GApplication ID (`com.appmage.shell.desktop`,
//! `org.appmage.Browser`, an app window's ID).
//!
//! The portal then asks its own question through the GTK backend's Access dialog and stores the
//! answer, forever, in the permission store (`devices` / `camera`). That second, foreign dialog is
//! not ours: it is not themed, it can open behind the shell's surfaces, and closing it stores "no".
//! Found on a test laptop (2026-12-12): `com.appmage.shell.desktop` held "no", so the Camera app never
//! saw a camera, and a web page that was granted the camera in our own dialog waited on the
//! portal's dialog instead.
//!
//! The person is asked once, by the OS: first-party chrome is trusted (`bridge.rs`), a web page
//! goes through `site_permissions.rs` / the Browser's own prompt, and a denial there never reaches
//! the portal. So each shell process that shows web content records the portal's answer for its own
//! ID as "yes" before its first page can ask. Login and lock screens never use a camera and are
//! left alone.

use gtk4::gio;
use gtk4::glib;
use gtk4::glib::prelude::*;

pub const PERMISSION_STORE_BUS: &str = "org.freedesktop.impl.portal.PermissionStore";
pub const PERMISSION_STORE_PATH: &str = "/org/freedesktop/impl/portal/PermissionStore";
pub const PERMISSION_STORE_IFACE: &str = "org.freedesktop.impl.portal.PermissionStore";

/// The `SetPermission(table, create, id, app, permissions)` arguments that let `app_id`'s
/// sandboxed web content reach the camera, or `None` for an ID the portal could not mean.
pub fn camera_grant_arguments(app_id: &str) -> Option<(String, bool, String, String, Vec<String>)> {
    let valid = !app_id.is_empty()
        && app_id.contains('.')
        && app_id.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'));
    if !valid {
        return None;
    }
    Some(("devices".into(), true, "camera".into(), app_id.to_string(), vec!["yes".into()]))
}

/// Records the grant for `app_id` (asynchronous; a missing portal is only logged).
pub fn grant_own_camera_access(app_id: &str) {
    let Some(arguments) = camera_grant_arguments(app_id) else { return };
    let app_id = app_id.to_string();
    gio::bus_get(gio::BusType::Session, None::<&gio::Cancellable>, move |bus| {
        let Ok(bus) = bus else {
            eprintln!("[camera-portal] no session bus; the camera portal may ask again for {app_id}");
            return;
        };
        let parameters = arguments.to_variant();
        bus.call(
            Some(PERMISSION_STORE_BUS),
            PERMISSION_STORE_PATH,
            PERMISSION_STORE_IFACE,
            "SetPermission",
            Some(&parameters),
            None,
            gio::DBusCallFlags::NONE,
            5000,
            None::<&gio::Cancellable>,
            move |result: Result<glib::Variant, glib::Error>| match result {
                Ok(_) => eprintln!("[camera-portal] camera access recorded for {app_id}"),
                Err(error) => eprintln!("[camera-portal] could not record camera access for {app_id}: {error}"),
            },
        );
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn grant_is_the_permission_store_camera_entry_for_the_app() {
        let arguments = camera_grant_arguments("com.appmage.shell.desktop").expect("a valid ID");
        assert_eq!(arguments.0, "devices");
        assert!(arguments.1, "the table is created when missing");
        assert_eq!(arguments.2, "camera");
        assert_eq!(arguments.3, "com.appmage.shell.desktop");
        assert_eq!(arguments.4, vec!["yes".to_string()]);
        assert_eq!(arguments.to_variant().type_().as_str(), "(sbssas)", "SetPermission's signature");
    }

    #[test]
    fn no_grant_for_an_id_the_portal_cannot_mean() {
        for id in ["", "shell", "com.appmage/../x", "com appmage.x"] {
            assert!(camera_grant_arguments(id).is_none(), "{id:?}");
        }
    }
}
