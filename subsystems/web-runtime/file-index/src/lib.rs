//! appmage-file-index: a per-user, always-current index of the file and folder names
//! in the home folder, answering name searches over a local socket.

pub mod config;
pub mod index;
pub mod inotify;
pub mod server;
