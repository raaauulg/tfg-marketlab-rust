//! Framing: every message is a 4-byte big-endian length followed by that many bytes of UTF-8 JSON
//! (one JSON object per frame). See `docs/fase2/PROTOCOL.md` for the message catalogue.
use anyhow::{anyhow, bail, Context, Result};
use serde_json::Value;
use std::io::{BufReader, BufWriter, Read, Write};
use std::os::unix::net::UnixStream;

pub const PROTOCOL_VERSION: i64 = 1;
const MAX_FRAME: usize = 64 << 20;

pub struct Io {
    r: BufReader<UnixStream>,
    w: BufWriter<UnixStream>,
    pub frames_out: u64,
    pub frames_in: u64,
    pub bytes_out: u64,
    pub bytes_in: u64,
}

impl Io {
    pub fn connect(path: &str) -> Result<Self> {
        let s = UnixStream::connect(path).with_context(|| format!("connecting to controller socket {path}"))?;
        let r = BufReader::with_capacity(1 << 16, s.try_clone()?);
        let w = BufWriter::with_capacity(1 << 16, s);
        Ok(Io {
            r,
            w,
            frames_out: 0,
            frames_in: 0,
            bytes_out: 0,
            bytes_in: 0,
        })
    }

    pub fn send(&mut self, v: &Value) -> Result<()> {
        let b = serde_json::to_vec(v)?;
        self.w.write_all(&(b.len() as u32).to_be_bytes())?;
        self.w.write_all(&b)?;
        self.w.flush()?;
        self.frames_out += 1;
        self.bytes_out += 4 + b.len() as u64;
        Ok(())
    }

    pub fn recv(&mut self) -> Result<Value> {
        let mut h = [0u8; 4];
        self.r
            .read_exact(&mut h)
            .map_err(|e| anyhow!("controller closed the socket: {e}"))?;
        let n = u32::from_be_bytes(h) as usize;
        if n > MAX_FRAME {
            bail!("frame of {n} bytes exceeds the limit");
        }
        let mut b = vec![0u8; n];
        self.r.read_exact(&mut b)?;
        self.frames_in += 1;
        self.bytes_in += 4 + n as u64;
        Ok(serde_json::from_slice(&b)?)
    }
}
