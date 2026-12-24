// Verifies a Unix account's password via the "polkit-1" PAM service.
//
// Used by OSElevationService (system-ui-server) as the single, canonical
// password-verification primitive behind both its own token-granting flow
// and its org.freedesktop.PolicyKit1.AuthenticationAgent implementation,
// replacing the previous `sudo -S -p '' -v` password relay. Routing through
// "polkit-1" (mkosi.extra/etc/pam.d/polkit-1) instead of "sudo"
// (system-auth) avoids a pam_unix fallthrough that could hard-lock a
// systemd-homed account via pam_faillock even with a correct password --
// see that PAM file's comments for the full explanation.
//
// Usage: appmage-pam-auth <username>, password on stdin (no trailing
// newline required). Exits 0 on success, 1 on authentication failure, 2 on
// misuse. Prints nothing to stdout; failure detail goes to stderr only, so
// callers can't accidentally leak it into a response body.

use pam::{Client, Conversation};
use std::env;
use std::ffi::{CStr, CString};
use std::io::{self, Read};
use std::process::ExitCode;

/// Gives the password once. pam_systemd_home asks again after a wrong one, up to five times and three seconds
/// apart: the same answer each time made one wrong password take about 14 seconds.
struct Once {
    username: String,
    password: Option<String>,
}

impl Conversation for Once {
    fn prompt_echo(&mut self, _message: &CStr) -> Result<CString, ()> {
        CString::new(self.username.as_str()).map_err(|_| ())
    }
    fn prompt_blind(&mut self, _message: &CStr) -> Result<CString, ()> {
        CString::new(self.password.take().ok_or(())?).map_err(|_| ())
    }
    fn info(&mut self, _message: &CStr) {}
    fn error(&mut self, message: &CStr) {
        eprintln!("[PAM ERROR] {}", message.to_string_lossy());
    }
}

fn main() -> ExitCode {
    let mut args = env::args();
    let _argv0 = args.next();
    let username = match args.next() {
        Some(u) if !u.is_empty() => u,
        _ => {
            eprintln!("Usage: appmage-pam-auth <username>");
            return ExitCode::from(2);
        }
    };

    let mut password = String::new();
    if let Err(e) = io::stdin().read_to_string(&mut password) {
        eprintln!("Failed to read password from stdin: {e}");
        return ExitCode::from(2);
    }
    let password = password.trim_end_matches('\n');

    let conversation = Once { username, password: Some(password.to_string()) };
    let mut client = match Client::with_conversation("polkit-1", conversation) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("pam_start failed: {e}");
            return ExitCode::from(2);
        }
    };

    match client.authenticate() {
        Ok(()) => {}
        Err(e) => {
            eprintln!("pam_authenticate failed: {e}");
            return ExitCode::from(1);
        }
    }

    match client.open_session() {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("pam_acct_mgmt/open_session failed: {e}");
            ExitCode::from(1)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_password_that_was_refused_is_not_given_again() {
        let mut conversation = Once { username: "ada".into(), password: Some("secret".into()) };
        assert_eq!(conversation.prompt_echo(c"login:").unwrap().as_c_str(), c"ada");
        assert_eq!(conversation.prompt_blind(c"Password:").unwrap().as_c_str(), c"secret");
        assert!(conversation.prompt_blind(c"Password incorrect, please try again:").is_err());
    }
}
