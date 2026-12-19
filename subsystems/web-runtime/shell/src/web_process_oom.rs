//! The shell's web processes are the kernel OOM killer's first choice, not the session.
//!
//! Every WebKitWebProcess the desktop shell starts inherits the shell's `oom_score_adj` (100,
//! the lowest a user manager may set). Small session plumbing runs at 200 (the user manager's
//! default), so under a global OOM the kernel killed `waitpid` (uwsm's session binding),
//! `dbus-broker` and the clipboard helpers before any 400 MB web process: the badness score
//! adds `oom_score_adj * (RAM + swap) / 1000` pages, which outweighs a web page's own size.
//! Losing `waitpid` ends the graphical session (seen on a test laptop, 2026-12-07).
//!
//! This raises each shell web process to `WEB_PROCESS_OOM_SCORE_ADJ`, so the biggest page is
//! killed instead and the shell shows its crash page or reloads it. Raising needs no privilege.
//! Only direct children named WebKitWebProces are touched; the network process stays with the
//! shell.

use gtk4::glib;

/// Above every session unit (100-200), so a web page is always the OOM killer's pick.
pub const WEB_PROCESS_OOM_SCORE_ADJ: i32 = 500;
const SCAN_SECS: u32 = 5;

/// The pids listed in `/proc/<pid>/task/*/children` texts (space-separated).
pub fn parse_children(texts: &[String]) -> Vec<u32> {
    let mut pids: Vec<u32> = texts
        .iter()
        .flat_map(|t| t.split_whitespace().filter_map(|p| p.parse().ok()).collect::<Vec<u32>>())
        .collect();
    pids.sort_unstable();
    pids.dedup();
    pids
}

/// The value to write to a process's oom_score_adj, or None when it is already at least
/// `target` (only ever raised: a person's or systemd's higher value is kept).
pub fn raised_adj(current: &str, target: i32) -> Option<i32> {
    match current.trim().parse::<i32>() {
        Ok(value) if value >= target => None,
        Ok(_) => Some(target),
        Err(_) => None,
    }
}

/// Raise the oom_score_adj of `parent`'s WebKitWebProcess children under `proc_root`.
/// Returns how many were raised.
pub fn raise_children(proc_root: &std::path::Path, parent: u32, target: i32) -> usize {
    let mut texts = Vec::new();
    if let Ok(tasks) = std::fs::read_dir(proc_root.join(parent.to_string()).join("task")) {
        for task in tasks.flatten() {
            if let Ok(text) = std::fs::read_to_string(task.path().join("children")) {
                texts.push(text);
            }
        }
    }
    let mut raised = 0;
    for pid in parse_children(&texts) {
        let dir = proc_root.join(pid.to_string());
        let comm = std::fs::read_to_string(dir.join("comm")).unwrap_or_default();
        if !comm.starts_with("WebKitWebProces") {
            continue;
        }
        let path = dir.join("oom_score_adj");
        let Some(value) = std::fs::read_to_string(&path).ok().and_then(|c| raised_adj(&c, target)) else {
            continue;
        };
        if std::fs::write(&path, value.to_string()).is_ok() {
            raised += 1;
        }
    }
    raised
}

/// Keep raising new web processes for the life of the shell.
pub fn start() {
    let me = std::process::id();
    let root = std::path::PathBuf::from("/proc");
    raise_children(&root, me, WEB_PROCESS_OOM_SCORE_ADJ);
    glib::timeout_add_seconds_local(SCAN_SECS, move || {
        raise_children(&root, me, WEB_PROCESS_OOM_SCORE_ADJ);
        glib::ControlFlow::Continue
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn children_from_every_thread() {
        let texts = vec!["12 40 ".to_string(), "".to_string(), "40 7\n".to_string()];
        assert_eq!(parse_children(&texts), vec![7, 12, 40]);
    }

    #[test]
    fn only_raises() {
        assert_eq!(raised_adj("100\n", 500), Some(500));
        assert_eq!(raised_adj("500", 500), None);
        assert_eq!(raised_adj("900", 500), None);
        assert_eq!(raised_adj("", 500), None);
    }

    #[test]
    fn raises_web_processes_but_not_the_network_process_or_others() {
        let root = std::env::temp_dir().join(format!("appmage-oom-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let task = root.join("10/task/10");
        std::fs::create_dir_all(&task).unwrap();
        std::fs::create_dir_all(root.join("10/task/11")).unwrap();
        std::fs::write(task.join("children"), "20 21").unwrap();
        std::fs::write(root.join("10/task/11/children"), "22").unwrap();
        for (pid, comm, adj) in [(20, "WebKitWebProces\n", "100"), (21, "WebKitNetworkPr\n", "100"), (22, "WebKitWebProces\n", "700")] {
            let dir = root.join(pid.to_string());
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join("comm"), comm).unwrap();
            std::fs::write(dir.join("oom_score_adj"), adj).unwrap();
        }
        assert_eq!(raise_children(&root, 10, 500), 1);
        let adj = |pid: u32| std::fs::read_to_string(root.join(pid.to_string()).join("oom_score_adj")).unwrap();
        assert_eq!(adj(20), "500", "a page process becomes the OOM killer's pick");
        assert_eq!(adj(21), "100", "the network process stays with the shell");
        assert_eq!(adj(22), "700", "a higher value is kept");
        let _ = std::fs::remove_dir_all(&root);
    }
}
