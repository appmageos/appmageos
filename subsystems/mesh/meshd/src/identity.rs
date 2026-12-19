//! The node's own keys (spec §5.3 step 2), created by meshd on first start and kept
//! in `identity.json` (0600, appmage-mesh) in the state directory. Nothing outside
//! meshd ever reads the private halves: Root1 never sees keys, the status socket
//! shows only public keys, and the agent forwards only `mesh-register`.
//!
//!   wireguard  X25519 keypair for the WireGuard interface (nodeKey)
//!   disco      X25519 keypair for path discovery (discoKey)
//!   sign       Ed25519 key for `mesh-rotate` and gossip (signKey)

use std::fs;
use std::io;
use std::path::Path;

use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use ed25519_dalek::{Signer, SigningKey};
use serde::{Deserialize, Serialize};
use x25519_dalek::{PublicKey, StaticSecret};

use crate::fsutil::write_atomic;

pub const IDENTITY_FILE: &str = "identity.json";

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Stored {
    v: u32,
    wireguard: String,
    disco: String,
    sign: String,
    /// Keys replaced by a rotation, kept until the portal confirms the new ones (§11.4).
    #[serde(default)]
    previous_wireguard: Option<String>,
}

pub struct Identity {
    wireguard: [u8; 32],
    disco: [u8; 32],
    sign: SigningKey,
    pub previous_wireguard: Option<[u8; 32]>,
}

impl std::fmt::Debug for Identity {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Identity").field("nodeKey", &self.node_key()).finish_non_exhaustive()
    }
}

fn random32() -> io::Result<[u8; 32]> {
    let mut b = [0u8; 32];
    getrandom::fill(&mut b).map_err(|e| io::Error::other(e.to_string()))?;
    Ok(b)
}

fn decode32(s: &str) -> io::Result<[u8; 32]> {
    B64.decode(s).ok().and_then(|v| <[u8; 32]>::try_from(v).ok()).ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "identity: bad key"))
}

fn x25519_public(secret: &[u8; 32]) -> String {
    B64.encode(PublicKey::from(&StaticSecret::from(*secret)).as_bytes())
}

/// This computer's name for the mesh, from its hostname: the first label, lowercase, with
/// anything but a-z, 0-9 and '-' turned into '-', trimmed to 63 characters and to an
/// alphanumeric start and end (the `mesh-register` name pattern). None for an empty or
/// placeholder hostname; the portal then keeps the machine's own name.
pub fn mesh_name(hostname: &str) -> Option<String> {
    let label = hostname.trim().split('.').next().unwrap_or("").to_lowercase();
    let mapped: String = label.chars().map(|c| if c.is_ascii_lowercase() || c.is_ascii_digit() { c } else { '-' }).collect();
    let cut: String = mapped.chars().take(63).collect();
    let name = cut.trim_matches('-').to_owned();
    match name.as_str() {
        "" | "localhost" | "localhost-localdomain" | "none" => None,
        _ => Some(name),
    }
}

impl Identity {
    /// Load the identity, creating it on first start.
    pub fn load_or_create(dir: &Path) -> io::Result<(Self, bool)> {
        match fs::read(dir.join(IDENTITY_FILE)) {
            Ok(bytes) => {
                let s: Stored = serde_json::from_slice(&bytes).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))?;
                if s.v != 1 {
                    return Err(io::Error::new(io::ErrorKind::InvalidData, "identity: unknown version"));
                }
                let previous_wireguard = s.previous_wireguard.as_deref().map(decode32).transpose()?;
                Ok((Self { wireguard: decode32(&s.wireguard)?, disco: decode32(&s.disco)?, sign: SigningKey::from_bytes(&decode32(&s.sign)?), previous_wireguard }, false))
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                let id = Self { wireguard: random32()?, disco: random32()?, sign: SigningKey::from_bytes(&random32()?), previous_wireguard: None };
                id.save(dir)?;
                Ok((id, true))
            }
            Err(e) => Err(e),
        }
    }

    pub fn save(&self, dir: &Path) -> io::Result<()> {
        fs::create_dir_all(dir)?;
        let s = Stored {
            v: 1,
            wireguard: B64.encode(self.wireguard),
            disco: B64.encode(self.disco),
            sign: B64.encode(self.sign.to_bytes()),
            previous_wireguard: self.previous_wireguard.map(|k| B64.encode(k)),
        };
        write_atomic(dir, IDENTITY_FILE, &serde_json::to_vec(&s).map_err(io::Error::other)?)
    }

    pub fn node_key(&self) -> String {
        x25519_public(&self.wireguard)
    }

    pub fn disco_key(&self) -> String {
        x25519_public(&self.disco)
    }

    /// The disco secret, for the path manager's boxes and ICE credentials (never leaves meshd).
    pub fn disco_secret(&self) -> [u8; 32] {
        self.disco
    }

    pub fn sign_key(&self) -> String {
        B64.encode(self.sign.verifying_key().to_bytes())
    }

    /// The WireGuard private key, for the kernel backend only.
    pub fn wireguard_private(&self) -> [u8; 32] {
        self.wireguard
    }

    /// `mesh-register` (spec §5.3 step 3). Identity comes from the agent session, not from here.
    /// `endpoints`: where peers may reach this machine (hints; kernel/addrs.rs), omitted when none.
    pub fn register_frame(&self, os_version: &str, name: Option<&str>, endpoints: &[String]) -> serde_json::Value {
        let mut f = serde_json::json!({
            "type": "mesh-register", "nodeKey": self.node_key(), "discoKey": self.disco_key(), "signKey": self.sign_key(),
            "osVersion": os_version.chars().take(64).collect::<String>()
        });
        if !endpoints.is_empty() {
            f["endpoints"] = endpoints.iter().take(16).cloned().collect::<Vec<_>>().into();
        }
        if let Some(n) = name {
            f["name"] = n.into();
        }
        f
    }

    /// Start a node-key rotation (§11.4): new WireGuard and disco keys, `mesh-rotate`
    /// signed by the node signing key over the JCS of its other fields.
    /// `mesh-leave` (§5.3 step 6): signed by the key being given up, so only the holder of the
    /// node's identity can retire it, and the portal can then enrol this machine afresh.
    pub fn leave_frame(&self, issued_at: &str) -> io::Result<serde_json::Value> {
        let body = serde_json::json!({ "type": "mesh-leave", "nodeKey": self.node_key(), "issuedAt": issued_at });
        let bytes = crate::jcs::canonicalize(&body).map_err(|e| io::Error::other(format!("{e:?}")))?;
        let mut frame = body;
        frame["sig"] = B64.encode(self.sign.sign(bytes.as_bytes()).to_bytes()).into();
        Ok(frame)
    }

    pub fn rotate(&mut self, issued_at: &str) -> io::Result<serde_json::Value> {
        let old = self.node_key();
        self.previous_wireguard = Some(self.wireguard);
        self.wireguard = random32()?;
        self.disco = random32()?;
        let body = serde_json::json!({ "type": "mesh-rotate", "oldNodeKey": old, "newNodeKey": self.node_key(), "newDiscoKey": self.disco_key(), "issuedAt": issued_at });
        let bytes = crate::jcs::canonicalize(&body).map_err(|e| io::Error::other(format!("{e:?}")))?;
        let mut frame = body;
        frame["sig"] = B64.encode(self.sign.sign(bytes.as_bytes()).to_bytes()).into();
        Ok(frame)
    }
}

#[cfg(test)]
mod name_tests {
    use super::mesh_name;

    #[test]
    fn the_hostname_becomes_a_valid_mesh_name() {
        assert_eq!(mesh_name("studio-pc\n").as_deref(), Some("studio-pc"));
        assert_eq!(mesh_name("Alexs_Laptop.local").as_deref(), Some("alexs-laptop"));
        assert_eq!(mesh_name("--build 01--").as_deref(), Some("build-01"));
        assert_eq!(mesh_name("Café").as_deref(), Some("caf"));
        let long = "a".repeat(80);
        assert_eq!(mesh_name(&long).map(|n| n.len()), Some(63));
        for empty in ["", "  \n", "---", "localhost", "localhost.localdomain", ".x"] {
            assert_eq!(mesh_name(empty), None, "{empty:?}");
        }
        // Every name it makes passes the frame schema's pattern.
        for h in ["A", "9-lives", "x".repeat(70).as_str(), "über-host", "a..b"] {
            if let Some(n) = mesh_name(h) {
                assert!(n.len() <= 63 && n.chars().next().unwrap().is_ascii_alphanumeric() && n.chars().last().unwrap().is_ascii_alphanumeric());
                assert!(n.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-'), "{n}");
            }
        }
    }
}
