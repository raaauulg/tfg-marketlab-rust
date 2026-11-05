//! Checked reading of the data files referenced from the configuration.

use anyhow::{bail, Context, Result};
use sha2::{Digest, Sha256};

/// Read `path`, check its SHA-256 and return the (decompressed if `.gz`) bytes.
pub(super) fn read_checked(path: &str, sha256: &str) -> Result<Vec<u8>> {
    let raw = std::fs::read(path).with_context(|| format!("cannot read {path}"))?;
    let digest = hex::encode(Sha256::digest(&raw));
    if digest != sha256.to_lowercase() {
        bail!("SHA-256 of {path} is {digest}, config says {sha256}");
    }
    if path.ends_with(".gz") {
        use std::io::Read;
        let mut out = Vec::new();
        flate2::read::GzDecoder::new(&raw[..])
            .read_to_end(&mut out)
            .with_context(|| format!("{path}: bad gzip"))?;
        Ok(out)
    } else {
        Ok(raw)
    }
}
