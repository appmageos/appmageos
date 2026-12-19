//! The kernel data plane (spec §4.4.3, §7.4): WireGuard and the interface over
//! netlink, the inbound set through Root1, conntrack over ctnetlink. Each piece is
//! opened lazily so a missing capability shows as an apply error, not a crash.

pub mod addrs;
pub mod ct;
pub mod nl;
pub mod root1;
pub mod rtnl;
pub mod wg;

use std::collections::BTreeSet;

use crate::apply::{DataPlane, PeerConfig, PeerStats, PlaneError};
use crate::map::Tuple;
use root1::AclSink;
use wg::{DeviceSet, PeerOp, Wg};

pub const IFNAME: &str = "amesh0";
pub const LISTEN_PORT: u16 = 41641;

fn err(what: &str) -> impl Fn(std::io::Error) -> PlaneError + '_ {
    move |e| PlaneError(format!("{what}: {e}"))
}

pub struct KernelPlane<A: AclSink> {
    pub ifname: String,
    pub listen_port: u16,
    acl: A,
    wg: Option<Wg>,
    /// The /32 routes each peer (by key) was given, so removing it removes them (rtnl::host_routes).
    routes: std::collections::BTreeMap<String, Vec<String>>,
    /// No relay thread: new peers take the map's first hint (see `PeerOp::WidenHinted`).
    hint_endpoints: bool,
}

impl<A: AclSink> KernelPlane<A> {
    pub fn new(acl: A) -> Self {
        Self { ifname: IFNAME.into(), listen_port: LISTEN_PORT, acl, wg: None, routes: Default::default(), hint_endpoints: false }
    }

    fn wg(&mut self) -> Result<&mut Wg, PlaneError> {
        if self.wg.is_none() {
            self.wg = Some(Wg::open().map_err(err("wireguard"))?);
        }
        Ok(self.wg.as_mut().expect("opened"))
    }

    fn peers_op(&mut self, peers: &[PeerConfig], op: PeerOp) -> Result<(), PlaneError> {
        let ifname = self.ifname.clone();
        // The kernel takes the first hint: drop our own addresses, our subnets first (addrs.rs).
        let ordered: Vec<PeerConfig>;
        let peers = match (op, addrs::local_addrs()) {
            (PeerOp::Widen | PeerOp::WidenHinted | PeerOp::Replace, Ok(local)) if peers.iter().any(|p| !p.endpoints.is_empty()) => {
                ordered = peers.iter().map(|p| PeerConfig { endpoints: addrs::order_for_peer(&p.endpoints, &local), ..p.clone() }).collect();
                &ordered[..]
            }
            _ => peers,
        };
        self.wg()?.set(&DeviceSet { ifname: &ifname, private_key: None, listen_port: None }, peers, op).map_err(err("wireguard"))?;
        self.route_peers(peers, op)
    }

    /// Per-peer /32 routes (rtnl.rs): added with the peer, removed with it.
    fn route_peers(&mut self, peers: &[PeerConfig], op: PeerOp) -> Result<(), PlaneError> {
        let mut r = rtnl::Rtnl::open().map_err(err("route"))?;
        for p in peers {
            if op == PeerOp::Remove {
                if let Some(old) = self.routes.remove(&p.node_key) {
                    r.remove_routes(&self.ifname, &old).map_err(err("route"))?;
                }
                continue;
            }
            let want = rtnl::host_routes(&p.allowed_ips);
            let entry = self.routes.entry(p.node_key.clone()).or_default();
            let gone: Vec<String> = if op == PeerOp::Replace { entry.iter().filter(|x| !want.contains(x)).cloned().collect() } else { Vec::new() };
            r.add_routes(&self.ifname, &want).map_err(err("route"))?;
            r.remove_routes(&self.ifname, &gone).map_err(err("route"))?;
            entry.retain(|x| !gone.contains(x));
            for w in want {
                if !entry.contains(&w) {
                    entry.push(w);
                }
            }
        }
        Ok(())
    }
}

impl<A: AclSink> DataPlane for KernelPlane<A> {
    fn up(&mut self, private_key: &[u8; 32], addresses: &[String]) -> Result<(), PlaneError> {
        rtnl::Rtnl::open().and_then(|mut r| r.ensure(&self.ifname, "wireguard", addresses)).map_err(err("interface"))?;
        let (ifname, port) = (self.ifname.clone(), self.listen_port);
        self.wg()?.set(&DeviceSet { ifname: &ifname, private_key: Some(private_key), listen_port: Some(port) }, &[], PeerOp::Widen).map_err(err("wireguard"))
    }

    fn down(&mut self) -> Result<(), PlaneError> {
        self.acl.set_mesh_acl(&BTreeSet::new()).map_err(PlaneError)?;
        self.routes.clear(); // the link's routes go with it
        rtnl::Rtnl::open().and_then(|mut r| r.delete(&self.ifname)).map_err(err("interface"))
    }

    fn widen(&mut self, peers: &[PeerConfig]) -> Result<(), PlaneError> {
        self.peers_op(peers, if self.hint_endpoints { PeerOp::WidenHinted } else { PeerOp::Widen })
    }

    fn swap_acl(&mut self, inbound: &BTreeSet<Tuple>) -> Result<(), PlaneError> {
        self.acl.set_mesh_acl(inbound).map_err(PlaneError)
    }

    fn remove_peers(&mut self, keys: &[String]) -> Result<(), PlaneError> {
        let peers: Vec<PeerConfig> = keys.iter().map(|k| PeerConfig { node_key: k.clone(), allowed_ips: BTreeSet::new(), endpoints: Vec::new() }).collect();
        self.peers_op(&peers, PeerOp::Remove)
    }

    fn set_allowed_ips(&mut self, peer: &PeerConfig) -> Result<(), PlaneError> {
        self.peers_op(std::slice::from_ref(peer), PeerOp::Replace)
    }

    fn flush_conntrack(&mut self, removed: &[Tuple]) -> Result<(), PlaneError> {
        ct::Conntrack::open().and_then(|mut c| c.flush(removed)).map(|_| ()).map_err(err("conntrack"))
    }

    fn peer_stats(&mut self) -> Result<Vec<PeerStats>, PlaneError> {
        let ifname = self.ifname.clone();
        self.wg()?.peers(&ifname).map_err(err("wireguard"))
    }

    fn local_endpoints(&mut self) -> Vec<String> {
        addrs::local_addrs().map(|l| addrs::advertised(&l, &self.ifname, self.listen_port)).unwrap_or_default()
    }

    fn set_hint_endpoints(&mut self, on: bool) {
        self.hint_endpoints = on;
    }

    fn set_endpoint(&mut self, node_key: &str, endpoint: std::net::SocketAddr) -> Result<(), PlaneError> {
        // Moves the endpoint only (never routes); a peer's first one also starts its handshake.
        let ifname = self.ifname.clone();
        let peer = PeerConfig { node_key: node_key.to_owned(), allowed_ips: Default::default(), endpoints: vec![endpoint.to_string()] };
        self.wg()?.set(&DeviceSet { ifname: &ifname, private_key: None, listen_port: None }, &[peer], PeerOp::Endpoint).map_err(err("wireguard"))
    }
}
