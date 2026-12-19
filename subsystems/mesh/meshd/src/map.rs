//! Peer map v1 (spec §5.4) and its signed envelope: strict decoding.
//!
//! The shape and limits mirror the portal's `mesh-core/src/map/map-schema.js`.
//! Unknown fields are refused, so both sides accept the same documents; the
//! shared vectors in `tests/vectors/maps.json` hold them to that.

use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use serde::Deserialize;
use serde_json::Value;

use crate::jcs;

pub const MAX_ENVELOPE_BYTES: usize = 4 * 1024 * 1024;

#[derive(Debug, Clone, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct PortSpec {
    pub proto: String,
    pub port: u32,
}

#[derive(Debug, Clone, Deserialize, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct PeerEntry {
    pub node_id: String,
    pub tenant_id: String,
    pub node_key: String,
    pub disco_key: String,
    pub addresses: Vec<String>,
    pub dns_name: String,
    pub endpoints: Vec<String>,
    pub key_not_after: String,
    #[serde(default)]
    pub grant_id: Option<String>,
    #[serde(default)]
    pub ports: Option<Vec<PortSpec>>,
    #[serde(default)]
    pub home_relay: Option<String>,
}

#[derive(Debug, Clone, Deserialize, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Acceptance {
    pub tenant_id: String,
    pub member_id: String,
}

#[derive(Debug, Clone, Deserialize, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Grant {
    pub id: String,
    pub from_tenant: String,
    pub to_tenant: String,
    pub nodes: Vec<String>,
    pub to_node: String,
    pub ports: Vec<PortSpec>,
    pub not_after: String,
    pub accepted_by: Vec<Acceptance>,
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq, Hash, PartialOrd, Ord)]
#[serde(deny_unknown_fields)]
pub struct Tuple {
    pub src: String,
    pub proto: String,
    pub ports: String,
}

#[derive(Debug, Clone, Deserialize, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct SelfInfo {
    pub addresses: Vec<String>,
    pub dns_name: String,
}

#[derive(Debug, Clone, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct PolicyRef {
    pub version: u64,
    pub hash: String,
}

#[derive(Debug, Clone, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Relay {
    pub id: String,
    pub host: String,
    pub tcp: u32,
    pub udp: u32,
}

#[derive(Debug, Clone, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct DnsRecord {
    pub name: String,
    pub addresses: Vec<String>,
}

#[derive(Debug, Clone, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Dns {
    pub domain: String,
    pub records: Vec<DnsRecord>,
}

#[derive(Debug, Clone, Deserialize, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct PeerMap {
    pub v: u32,
    pub tenant_id: String,
    pub node: String,
    pub seq: u64,
    pub issued_at: String,
    pub not_after: String,
    #[serde(rename = "self")]
    pub self_: SelfInfo,
    pub peers: Vec<PeerEntry>,
    pub grants: Vec<Grant>,
    pub policy: PolicyRef,
    pub inbound: Vec<Tuple>,
    pub forward: Vec<Value>,
    pub relays: Vec<Relay>,
    pub dns: Dns,
    pub ext: Value,
    pub revoked: Vec<String>,
}

/// A decoded envelope: the typed map plus the exact bytes the signature covers.
#[derive(Debug, Clone)]
pub struct Envelope {
    pub key_id: String,
    pub map: PeerMap,
    pub signed_bytes: Vec<u8>,
    pub signature: [u8; 64],
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Malformed(pub String);

fn bad(msg: impl Into<String>) -> Malformed {
    Malformed(msg.into())
}

fn id_ok(s: &str) -> bool {
    !s.is_empty() && s.len() <= 128 && s.bytes().all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
}

/// A base64 string of exactly 32 bytes with canonical padding.
pub fn key32(s: &str) -> Option<[u8; 32]> {
    if s.len() != 44 {
        return None;
    }
    let bytes = B64.decode(s).ok()?;
    let arr: [u8; 32] = bytes.try_into().ok()?;
    // Canonical: re-encoding gives the same text (no non-zero trailing bits).
    if B64.encode(arr) != s { None } else { Some(arr) }
}

/// UTC ISO-8601 `YYYY-MM-DDTHH:MM:SS[.mmm]Z` → milliseconds since the epoch.
/// Unix ms to `YYYY-MM-DDTHH:MM:SSZ` (civil from days, Howard Hinnant's algorithm).
pub fn iso_of_ms(ms: i64) -> String {
    let secs = ms.div_euclid(1000);
    let (days, rem) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z", rem / 3600, rem % 3600 / 60, rem % 60)
}

pub fn iso_ms(s: &str) -> Option<i64> {
    let b = s.as_bytes();
    if !(b.len() == 20 || (b.len() >= 22 && b.len() <= 24)) || *b.last()? != b'Z' {
        return None;
    }
    let num = |r: std::ops::Range<usize>| -> Option<i64> {
        let t = s.get(r)?;
        if t.bytes().all(|c| c.is_ascii_digit()) { t.parse().ok() } else { None }
    };
    if b[4] != b'-' || b[7] != b'-' || b[10] != b'T' || b[13] != b':' || b[16] != b':' {
        return None;
    }
    let (y, mo, d, h, mi, se) = (num(0..4)?, num(5..7)?, num(8..10)?, num(11..13)?, num(14..16)?, num(17..19)?);
    let mut ms = 0;
    if b.len() > 20 {
        if b[19] != b'.' {
            return None;
        }
        let frac = s.get(20..b.len() - 1)?;
        if frac.is_empty() || frac.len() > 3 || !frac.bytes().all(|c| c.is_ascii_digit()) {
            return None;
        }
        ms = frac.parse::<i64>().ok()? * 10_i64.pow(3 - frac.len() as u32);
    }
    let leap = |y: i64| (y % 4 == 0 && y % 100 != 0) || y % 400 == 0;
    let mdays = [31, if leap(y) { 29 } else { 28 }, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    if !(1..=12).contains(&mo) || d < 1 || d > mdays[(mo - 1) as usize] || h > 23 || mi > 59 || se > 59 {
        return None;
    }
    // Days from civil (Howard Hinnant's algorithm).
    let (yy, m) = if mo <= 2 { (y - 1, mo + 9) } else { (y, mo - 3) };
    let era = yy.div_euclid(400);
    let yoe = yy - era * 400;
    let doy = (153 * m + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some(((days * 24 + h) * 60 + mi) * 60_000 + se * 1000 + ms)
}

fn cidr_ok(s: &str) -> bool {
    if s.len() > 64 {
        return false;
    }
    let Some((addr, len)) = s.split_once('/') else { return false };
    if len.is_empty() || len.len() > 3 || !len.bytes().all(|c| c.is_ascii_digit()) {
        return false;
    }
    let v4 = addr.split('.').count() == 4 && addr.split('.').all(|p| !p.is_empty() && p.len() <= 3 && p.bytes().all(|c| c.is_ascii_digit())) && len.len() <= 2;
    let v6 = !addr.is_empty() && addr.bytes().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase() || c == b':');
    v4 || v6
}

fn ports_ok(s: &str) -> bool {
    if s.is_empty() {
        return true;
    }
    let digits = |t: &str| !t.is_empty() && t.len() <= 5 && t.bytes().all(|c| c.is_ascii_digit());
    match s.split_once('-') {
        Some((a, b)) => digits(a) && digits(b),
        None => digits(s),
    }
}

fn proto_ok(p: &str) -> bool {
    matches!(p, "tcp" | "udp" | "icmp")
}

fn check_port_spec(p: &PortSpec) -> Result<(), Malformed> {
    if !proto_ok(&p.proto) || p.port > 65535 {
        return Err(bad("bad port spec"));
    }
    Ok(())
}

fn check_len<T>(v: &[T], max: usize, what: &str) -> Result<(), Malformed> {
    if v.len() > max { Err(bad(format!("too many {what}"))) } else { Ok(()) }
}

fn check_str(s: &str, max: usize, what: &str) -> Result<(), Malformed> {
    if s.len() > max { Err(bad(format!("{what} too long"))) } else { Ok(()) }
}

/// Value limits the serde derive can't express (mirrors map-schema.js).
pub fn validate(map: &PeerMap) -> Result<(), Malformed> {
    if map.v != 1 {
        return Err(bad("unsupported map version"));
    }
    if !id_ok(&map.tenant_id) || !id_ok(&map.node) {
        return Err(bad("bad id"));
    }
    if map.seq < 1 || map.seq > jcs::MAX_SAFE_INTEGER as u64 {
        return Err(bad("bad seq"));
    }
    iso_ms(&map.issued_at).ok_or_else(|| bad("bad issuedAt"))?;
    iso_ms(&map.not_after).ok_or_else(|| bad("bad notAfter"))?;
    check_len(&map.self_.addresses, 4, "self addresses")?;
    if !map.self_.addresses.iter().all(|a| cidr_ok(a)) {
        return Err(bad("bad self address"));
    }
    check_str(&map.self_.dns_name, 253, "dnsName")?;
    check_len(&map.peers, 4096, "peers")?;
    for p in &map.peers {
        if !id_ok(&p.node_id) || !id_ok(&p.tenant_id) {
            return Err(bad("bad peer id"));
        }
        key32(&p.node_key).ok_or_else(|| bad("bad nodeKey"))?;
        key32(&p.disco_key).ok_or_else(|| bad("bad discoKey"))?;
        check_len(&p.addresses, 64, "peer addresses")?;
        if !p.addresses.iter().all(|a| cidr_ok(a)) {
            return Err(bad("bad peer address"));
        }
        check_str(&p.dns_name, 253, "peer dnsName")?;
        check_len(&p.endpoints, 16, "endpoints")?;
        if p.endpoints.iter().any(|e| e.len() > 64) {
            return Err(bad("endpoint too long"));
        }
        iso_ms(&p.key_not_after).ok_or_else(|| bad("bad keyNotAfter"))?;
        if let Some(g) = &p.grant_id
            && !id_ok(g) {
                return Err(bad("bad grantId"));
            }
        if let Some(ports) = &p.ports {
            check_len(ports, 64, "peer ports")?;
            for port in ports {
                check_port_spec(port)?;
            }
        }
        if let Some(r) = &p.home_relay {
            check_str(r, 64, "homeRelay")?;
        }
    }
    check_len(&map.grants, 1024, "grants")?;
    for g in &map.grants {
        if !id_ok(&g.id) || !id_ok(&g.from_tenant) || !id_ok(&g.to_tenant) {
            return Err(bad("bad grant id"));
        }
        check_len(&g.nodes, 256, "grant nodes")?;
        if !g.nodes.iter().all(|n| id_ok(n)) || !(g.to_node.is_empty() || id_ok(&g.to_node)) {
            return Err(bad("bad grant node"));
        }
        check_len(&g.ports, 64, "grant ports")?;
        for port in &g.ports {
            check_port_spec(port)?;
        }
        iso_ms(&g.not_after).ok_or_else(|| bad("bad grant notAfter"))?;
        check_len(&g.accepted_by, 8, "acceptances")?;
        if !g.accepted_by.iter().all(|a| id_ok(&a.tenant_id) && id_ok(&a.member_id)) {
            return Err(bad("bad acceptance"));
        }
    }
    if map.policy.hash.len() != 64 || !map.policy.hash.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)) {
        return Err(bad("bad policy hash"));
    }
    check_len(&map.inbound, 65_536, "inbound tuples")?;
    for t in &map.inbound {
        if !cidr_ok(&t.src) || !proto_ok(&t.proto) || t.ports.len() > 11 || !ports_ok(&t.ports) {
            return Err(bad("bad tuple"));
        }
    }
    if !map.forward.is_empty() {
        return Err(bad("forward tuples are not supported in map v1 yet"));
    }
    check_len(&map.relays, 32, "relays")?;
    for r in &map.relays {
        if !id_ok(&r.id) || r.host.len() > 253 || !(1..=65535).contains(&r.tcp) || !(1..=65535).contains(&r.udp) {
            return Err(bad("bad relay"));
        }
    }
    check_str(&map.dns.domain, 253, "dns domain")?;
    check_len(&map.dns.records, 4096, "dns records")?;
    for r in &map.dns.records {
        check_str(&r.name, 253, "dns name")?;
        check_len(&r.addresses, 4, "dns addresses")?;
        if r.addresses.iter().any(|a| a.len() > 64) {
            return Err(bad("dns address too long"));
        }
    }
    check_len(&map.revoked, 4096, "revoked keys")?;
    if !map.revoked.iter().all(|k| key32(k).is_some()) {
        return Err(bad("bad revoked key"));
    }
    Ok(())
}

/// Decode `{ v: 1, keyId, map, sig }`. The signed bytes are the JCS of the `map`
/// value exactly as received (not a re-serialization of the typed struct).
pub fn decode_envelope(input: &[u8]) -> Result<Envelope, Malformed> {
    if input.len() > MAX_ENVELOPE_BYTES {
        return Err(bad("envelope too large"));
    }
    let value: Value = serde_json::from_slice(input).map_err(|_| bad("not JSON"))?;
    decode_envelope_value(value)
}

pub fn decode_envelope_value(value: Value) -> Result<Envelope, Malformed> {
    let Value::Object(mut obj) = value else { return Err(bad("envelope is not an object")) };
    if obj.len() != 4 {
        return Err(bad("envelope must have exactly v, keyId, map, sig"));
    }
    if obj.get("v") != Some(&Value::from(1)) {
        return Err(bad("unsupported envelope version"));
    }
    let key_id = match obj.get("keyId") {
        Some(Value::String(s)) if s.len() == 16 && s.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)) => s.clone(),
        _ => return Err(bad("bad keyId")),
    };
    let sig_text = match obj.get("sig") {
        Some(Value::String(s)) if s.len() == 88 => s.clone(),
        _ => return Err(bad("bad sig")),
    };
    let sig_bytes = B64.decode(&sig_text).map_err(|_| bad("bad sig"))?;
    let signature: [u8; 64] = sig_bytes.try_into().map_err(|_| bad("bad sig"))?;
    let map_value = obj.remove("map").ok_or_else(|| bad("missing map"))?;
    let signed_bytes = jcs::canonicalize(&map_value).map_err(|e| bad(e.0))?.into_bytes();
    let map: PeerMap = serde_json::from_value(map_value).map_err(|e| bad(format!("map: {e}")))?;
    validate(&map)?;
    Ok(Envelope { key_id, map, signed_bytes, signature })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn iso_times() {
        assert_eq!(iso_ms("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(iso_ms("2026-12-13T10:00:00Z"), Some(1_797_156_000_000));
        assert_eq!(iso_ms("2026-12-13T10:00:00.5Z"), Some(1_797_156_000_500));
        assert_eq!(iso_ms("2026-02-30T10:00:00Z"), None);
        assert_eq!(iso_ms("2026-12-13 10:00:00Z"), None);
        assert_eq!(iso_ms("2026-12-13T10:00:00+01:00"), None);
    }

    #[test]
    fn keys() {
        assert!(key32(&B64.encode([7u8; 32])).is_some());
        assert!(key32("AAAA").is_none());
        // Non-canonical trailing bits.
        let mut s = B64.encode([0u8; 32]);
        s.replace_range(42..43, "B");
        assert!(key32(&s).is_none());
    }
}
