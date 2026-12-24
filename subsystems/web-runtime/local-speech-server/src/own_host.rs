//! This listener answers only for its own names and port (AGENTS.md §9.A). A website's own domain that
//! resolves to this computer must never become a second name for a local service.

/// Whether a request's header block names this computer and `port`, exactly once.
pub fn is_for_this_listener(head: &str, port: u16) -> bool {
    let mut hosts = head.lines().skip(1).filter_map(|line| line.split_once(':')).filter(|(name, _)| name.eq_ignore_ascii_case("host"));
    let (Some((_, host)), None) = (hosts.next(), hosts.next()) else { return false };
    let host = host.trim().to_ascii_lowercase();
    ["localhost", "127.0.0.1", "[::1]"].iter().any(|name| host == format!("{name}:{port}"))
}

#[cfg(test)]
mod tests {
    use super::is_for_this_listener;

    fn asks(host: &str) -> bool {
        is_for_this_listener(&format!("POST /v1/audio/speech HTTP/1.1\r\nAccept: */*\r\n{host}"), 7201)
    }

    #[test]
    fn only_its_own_names_and_port() {
        for own in ["Host: 127.0.0.1:7201", "host: LOCALHOST:7201", "Host: [::1]:7201"] {
            assert!(asks(own), "{own}");
        }
        for other in ["", "Host: example.com:7201", "Host: 127.0.0.1", "Host: 127.0.0.1:7202", "Host: 127.0.0.1.example.com:7201", "Host: 127.0.0.1:7201\r\nHost: example.com"] {
            assert!(!asks(other), "{other}");
        }
    }
}
