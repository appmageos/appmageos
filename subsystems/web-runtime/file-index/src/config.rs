//! The helper's configuration. The session server writes it (Settings > File search,
//! plus the places other search providers own); the helper reads it at start and on
//! `reload-config`. Every field has a safe default, so a hand-run helper only needs `--root`.

use serde::Deserialize;
use std::path::{Path, PathBuf};

/// Folder names never worth showing by name: caches, version-control internals, dependency and
/// build trees, trash. Hidden names are skipped separately (unless `showHidden`).
pub const DEFAULT_SKIP_NAMES: &[&str] = &[
    ".git", ".hg", ".svn", ".cache", ".Trash", "node_modules", "__pycache__", ".venv", "venv",
    ".tox", ".mypy_cache", ".pytest_cache", ".gradle", ".next", ".nuxt", ".parcel-cache",
    "target",
];

/// A folder holding one of these files is not indexed (nor is the folder itself): `.noindex`
/// is the person's own switch; CACHEDIR.TAG marks a cache or build tree (Cargo's target/, many
/// tools' caches); pyvenv.cfg marks a Python virtual environment.
pub const DEFAULT_MARKERS: &[&str] = &[".noindex", "CACHEDIR.TAG", "pyvenv.cfg"];

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Config {
    pub enabled: bool,
    /// Folders to index (absolute). Nested roots are indexed once.
    pub roots: Vec<PathBuf>,
    /// Absolute paths never indexed (files or folders, with everything inside).
    pub exclude_paths: Vec<PathBuf>,
    /// Name endings never indexed, compared case-insensitively (".amstudio").
    pub exclude_suffixes: Vec<String>,
    /// Exact names never indexed (files or folders).
    pub skip_names: Vec<String>,
    /// Files whose presence hides their folder.
    pub markers: Vec<String>,
    pub show_hidden: bool,
}

impl Default for Config {
    fn default() -> Self {
        Config {
            enabled: true,
            roots: Vec::new(),
            exclude_paths: Vec::new(),
            exclude_suffixes: Vec::new(),
            skip_names: DEFAULT_SKIP_NAMES.iter().map(|s| s.to_string()).collect(),
            markers: DEFAULT_MARKERS.iter().map(|s| s.to_string()).collect(),
            show_hidden: false,
        }
    }
}

impl Config {
    pub fn load(path: &Path) -> Result<Config, String> {
        let text = std::fs::read(path).map_err(|e| format!("cannot read {}: {e}", path.display()))?;
        let mut config: Config = serde_json::from_slice(&text).map_err(|e| format!("invalid config {}: {e}", path.display()))?;
        config.normalize();
        Ok(config)
    }

    /// Absolute, trailing-slash-free paths; lowercase suffixes; ".noindex" always a marker.
    pub fn normalize(&mut self) {
        let clean = |p: &PathBuf| -> Option<PathBuf> {
            if !p.is_absolute() {
                return None;
            }
            let s = p.to_string_lossy();
            let t = s.trim_end_matches('/');
            Some(PathBuf::from(if t.is_empty() { "/" } else { t }))
        };
        self.roots = self.roots.iter().filter_map(clean).collect();
        self.roots.sort();
        self.roots.dedup();
        self.exclude_paths = self.exclude_paths.iter().filter_map(clean).collect();
        self.exclude_suffixes = self.exclude_suffixes.iter().map(|s| s.trim_start_matches('*').to_lowercase()).filter(|s| !s.is_empty()).collect();
        if !self.markers.iter().any(|m| m == ".noindex") {
            self.markers.push(".noindex".into());
        }
    }
}
