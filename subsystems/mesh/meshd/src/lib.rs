//! appmage-meshd (spec: project/docs/architecture/specs/appmage-mesh-network.md).
//! Map decoding and verification, last-known-good, the atomic apply state machine,
//! identity and pinned enrolment, the service (control and status requests) and its
//! sockets. Kernel access (WireGuard and rtnetlink, conntrack, nft through Root1)
//! sits behind `apply::DataPlane` in `kernel`.
#![forbid(unsafe_code)]

pub mod apply;
pub mod control;
pub mod daemon;
pub mod enrolment;
pub mod fsutil;
pub mod identity;
pub mod jcs;
pub mod kernel;
pub mod lkg;
pub mod disco;
pub mod map;
pub mod path;
pub mod relay;
pub mod roam;
pub mod server;
pub mod sharedsock;
pub mod service;
pub mod verify;
