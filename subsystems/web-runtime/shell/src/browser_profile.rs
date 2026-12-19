//! Immutable launch identity for a Browser window, shared by both shell modes.
use std::path::{Path, PathBuf};
use uuid::Uuid;

#[derive(Clone, Copy)]
pub(crate) struct BrowserProfile {
    id: Option<Uuid>,
    pub(crate) private: bool,
}

impl BrowserProfile {
    /// The profile's name for state shared by its windows; `None` for a private window.
    pub(crate) fn shared_key(self) -> Option<String> {
        (!self.private).then(|| self.id.map_or_else(|| "default".to_string(), |id| id.to_string()))
    }

    pub(crate) fn parse(route: &str) -> Option<Self> {
        let url = url::Url::parse(route).ok()?;
        if url.path() != "/browser" {
            return None;
        }
        let mut profile = None;
        let mut private = None;
        for (key, value) in url.query_pairs() {
            match key.as_ref() {
                "browserProfileId" if profile.is_none() => profile = Some(value),
                "incognito" if private.is_none() => private = Some(value),
                "browserProfileId" | "incognito" => return None,
                _ => {}
            }
        }
        let id = match profile.as_deref() {
            None | Some("default") => None,
            Some(raw) => {
                let id = Uuid::parse_str(raw).ok()?;
                if id.get_version_num() != 4
                    || id.get_variant() != uuid::Variant::RFC4122
                    || id.to_string() != raw
                {
                    return None;
                }
                Some(id)
            }
        };
        let private = match private.as_deref() {
            None | Some("false") => false,
            Some("true") => true,
            _ => return None,
        };
        Some(Self { id, private })
    }

    pub(crate) fn data_dir(self, home: &Path) -> Option<PathBuf> {
        if self.private {
            return None;
        }
        let root = home.join("appmage/browser");
        Some(match self.id {
            None => root,
            Some(id) => root.join("profiles").join(id.to_string()),
        })
    }

    pub(crate) fn new_tab_url(self) -> String {
        let mut url = String::from("http://localhost:7070/desktop?overlay=OsBrowserNewTab");
        if let Some(id) = self.id {
            url.push_str(&format!("&browserProfileId={id}"));
        }
        if self.private {
            url.push_str("&incognito=true");
        }
        url
    }
}
