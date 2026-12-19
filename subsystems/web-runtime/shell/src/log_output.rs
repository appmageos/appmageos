//! `println!` and `eprintln!` for this program: a line that cannot be written is dropped.
//!
//! The standard macros end the program when stdout or stderr refuses a write (a full log folder, a reader
//! that went away). Here that would be the whole desktop, because of a log line. Declared first in main.rs
//! with `#[macro_use]`, these take the place of the standard ones in every module.
//! Where the lines go, and why they never touch the disk: appmage-log-keeper.

macro_rules! println {
    ($($arg:tt)*) => {{
        use std::io::Write as _;
        let _ = writeln!(std::io::stdout(), $($arg)*);
    }};
}

macro_rules! eprintln {
    ($($arg:tt)*) => {{
        use std::io::Write as _;
        let _ = writeln!(std::io::stderr(), $($arg)*);
    }};
}

#[cfg(test)]
mod tests {
    /// In a process of its own, with both outputs on /dev/full, where every write fails.
    #[test]
    fn a_full_log_does_not_end_the_program() {
        const CHILD: &str = "APPMAGE_LOG_OUTPUT_CHILD";
        unsafe extern "C" {
            fn dup2(from: i32, to: i32) -> i32;
        }
        if std::env::var_os(CHILD).is_some() {
            use std::os::fd::AsRawFd;
            let full = std::fs::OpenOptions::new().write(true).open("/dev/full").unwrap();
            for output in [1, 2] {
                assert_eq!(unsafe { dup2(full.as_raw_fd(), output) }, output);
            }
            for number in 0..3000 {
                println!("line {number}");
                eprintln!("line {number}");
            }
            println!();
            std::process::exit(42); // reached only if no line ended the program
        }
        let child = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["a_full_log_does_not_end_the_program", "--nocapture", "--test-threads=1"])
            .env(CHILD, "1").output().unwrap();
        assert_eq!(child.status.code(), Some(42));
    }
}
