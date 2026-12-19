//! Last-known-good (spec §4.4.4, §13.4): the last map that was applied, kept as
//! the exact signed envelope so it is re-verified (signature and seq) at boot,
//! before the agent channel is up. The LKG never expires as a whole.
//!
//! Files in the state directory (`/var/lib/appmage/mesh`, 0600, user appmage-mesh):
//!   lkg.json   the signed envelope bytes as received
//!   last-seq   the seq of that map, decimal
//! Writes are atomic: temp file, fsync, rename, fsync of the directory. meshd runs
//! this on its own thread; it is not a request path.

use std::fs;
use std::io;
use std::path::PathBuf;

use crate::fsutil::write_atomic;

use crate::verify::{Reject, SeqRule, Verified, Verifier};

pub trait LkgCommit {
    fn commit(&mut self, envelope: &[u8], seq: u64) -> io::Result<()>;
}

pub struct LkgStore {
    dir: PathBuf,
}

#[derive(Debug)]
pub enum LkgLoad {
    /// Nothing stored yet (first start after enrolment).
    Empty,
    /// A verified LKG and the seq it was committed with.
    Valid(Box<Verified>),
    /// Stored but refused: corrupt, re-signed by an unpinned key, or seq went backwards.
    Rejected(Reject),
}

impl LkgStore {
    pub fn new(dir: impl Into<PathBuf>) -> Self {
        Self { dir: dir.into() }
    }

    fn lkg_path(&self) -> PathBuf {
        self.dir.join("lkg.json")
    }

    fn seq_path(&self) -> PathBuf {
        self.dir.join("last-seq")
    }

    /// The seq replay protection compares against (0 when nothing was applied yet).
    pub fn last_seq(&self) -> io::Result<u64> {
        match fs::read_to_string(self.seq_path()) {
            Ok(s) => s.trim().parse().map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "last-seq is not a number")),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(0),
            Err(e) => Err(e),
        }
    }

    /// Load and re-verify the LKG at boot.
    pub fn load(&self, verifier: &Verifier, now_ms: i64) -> io::Result<LkgLoad> {
        let bytes = match fs::read(self.lkg_path()) {
            Ok(b) => b,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(LkgLoad::Empty),
            Err(e) => return Err(e),
        };
        let last = match self.last_seq() {
            Ok(n) => n,
            Err(_) => return Ok(LkgLoad::Rejected(Reject::Malformed("last-seq unreadable".into()))),
        };
        Ok(match verifier.verify(&bytes, last, now_ms, SeqRule::AtLeast) {
            Ok(v) => LkgLoad::Valid(Box::new(v)),
            Err(r) => LkgLoad::Rejected(r),
        })
    }
}

impl LkgCommit for LkgStore {
    /// lkg.json first, then last-seq: a crash between them leaves last-seq at the
    /// older value, which the AtLeast boot rule still accepts.
    fn commit(&mut self, envelope: &[u8], seq: u64) -> io::Result<()> {
        fs::create_dir_all(&self.dir)?;
        write_atomic(&self.dir, "lkg.json", envelope)?;
        write_atomic(&self.dir, "last-seq", seq.to_string().as_bytes())
    }
}

impl LkgStore {
    /// Leaving the mesh (§5.3 step 6): forget the map; identity and enrolment are wiped by the caller.
    pub fn wipe(&self) -> io::Result<()> {
        for name in ["lkg.json", "last-seq"] {
            match fs::remove_file(self.dir.join(name)) {
                Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
                _ => {}
            }
        }
        Ok(())
    }
}
