//! Recordings (`.mlrec`, protocol §4).
//!
//! ```text
//! magic "MLREC1\n"
//! u32 header_len (little-endian), header (JSON): { proto, hello, index: [[q0, offset, length], ...], stats, end_q }
//! chunks: each one a gzip member holding consecutive messages, each prefixed by a u32 length (little-endian)
//! ```
//!
//! What the protocol leaves open is settled as the front end's reader expects it
//! (`web/src/core/recording/format.ts`): every `u32` is little-endian; `offset` and `length` are bytes of
//! the compressed chunk, with `offset` counted from the first byte after the header; `q0` is the first
//! quantum of the key frame that opens the chunk; `end_q` is one past the last quantum.
//!
//! A recording in progress is a directory with the chunks back to back (`chunks.bin`) and the header
//! in a side file (`header.json`), rewritten after every chunk. [`recover`] turns such a directory, or
//! what is left of it after a crash, into a recording; [`Reader`] also opens a truncated recording and
//! keeps every complete chunk.

use anyhow::{bail, ensure, Context, Result};
use bytes::Bytes;
use flate2::write::GzEncoder;
use flate2::Compression;
use serde_json::{json, Map, Value};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use crate::wire::{self, Envelope};

/// First bytes of a recording.
pub const MAGIC: &[u8; 7] = b"MLREC1\n";
/// Bytes before the header: the magic and the header length.
pub const PREAMBLE: usize = MAGIC.len() + 4;
/// Name of the chunk file of a recording in progress.
pub const DATA_FILE: &str = "chunks.bin";
/// Name of the side header of a recording in progress.
pub const HEADER_FILE: &str = "header.json";
/// Largest header a reader accepts.
const MAX_HEADER: usize = 256 * 1024 * 1024;

/// One chunk of a recording.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ChunkRow {
    /// First quantum of the key frame that opens the chunk.
    pub q0: u64,
    /// Offset of the compressed chunk, counted from the first byte after the header.
    pub offset: u64,
    /// Length of the compressed chunk.
    pub length: u64,
    /// One past the last quantum of the chunk.
    pub end_q: u64,
}

/// Compresses consecutive messages into one chunk.
///
/// # Errors
/// Only if compression fails, which would be a bug.
pub fn encode_chunk<'a>(msgs: impl IntoIterator<Item = &'a [u8]>) -> Result<Vec<u8>> {
    let mut enc = GzEncoder::new(Vec::new(), Compression::default());
    for m in msgs {
        enc.write_all(&u32::try_from(m.len())?.to_le_bytes())?;
        enc.write_all(m)?;
    }
    Ok(enc.finish()?)
}

/// The messages of one compressed chunk.
///
/// # Errors
/// Fails if the chunk is not a complete gzip member of length-prefixed messages.
pub fn decode_chunk(gz: &[u8]) -> Result<Vec<Bytes>> {
    let mut plain = Vec::new();
    flate2::read::GzDecoder::new(gz)
        .read_to_end(&mut plain)
        .context("decompressing a chunk")?;
    let mut out = Vec::new();
    let mut at = 0usize;
    while at < plain.len() {
        ensure!(at + 4 <= plain.len(), "a chunk ends in the middle of a message length");
        let n = u32::from_le_bytes(plain[at..at + 4].try_into().expect("4 bytes")) as usize;
        at += 4;
        ensure!(at + n <= plain.len(), "a chunk ends in the middle of a message");
        out.push(Bytes::copy_from_slice(&plain[at..at + n]));
        at += n;
    }
    Ok(out)
}

/// The header of a recording.
pub fn header(hello: &Value, rows: &[ChunkRow], extra: Map<String, Value>) -> Value {
    let mut m = Map::new();
    m.insert("proto".into(), Value::from(wire::PROTO));
    m.insert("hello".into(), hello.clone());
    m.insert(
        "index".into(),
        Value::Array(rows.iter().map(|r| json!([r.q0, r.offset, r.length])).collect()),
    );
    m.insert("stats".into(), json!({}));
    if let Some(last) = rows.last() {
        m.insert("end_q".into(), Value::from(last.end_q));
        m.insert(
            "end_qs".into(),
            Value::Array(rows.iter().map(|r| Value::from(r.end_q)).collect()),
        );
    }
    for (k, v) in extra {
        m.insert(k, v);
    }
    Value::Object(m)
}

/// Writes a recording: the preamble, `header` and the chunk bytes, through a temporary file renamed
/// into place. Returns the size of the file.
///
/// # Errors
/// Fails on any I/O error.
pub fn write_file(path: &Path, header: &Value, chunks: &[&[u8]]) -> Result<u64> {
    let head = serde_json::to_vec(header)?;
    let tmp = path.with_extension("mlrec.tmp");
    let mut f =
        std::io::BufWriter::new(std::fs::File::create(&tmp).with_context(|| format!("creating {}", tmp.display()))?);
    f.write_all(MAGIC)?;
    f.write_all(&u32::try_from(head.len())?.to_le_bytes())?;
    f.write_all(&head)?;
    let mut size = (PREAMBLE + head.len()) as u64;
    for c in chunks {
        f.write_all(c)?;
        size += c.len() as u64;
    }
    f.into_inner().map_err(|e| e.into_error())?.sync_all()?;
    std::fs::rename(&tmp, path).with_context(|| format!("renaming {} into place", tmp.display()))?;
    Ok(size)
}

/// Writes a recording like [`write_file`], with the chunk bytes produced by `body` (which returns how many
/// it wrote): a long recording is copied in blocks instead of being held in memory.
///
/// # Errors
/// Fails on any I/O error, or if `body` fails.
pub fn write_file_with(path: &Path, header: &Value, body: impl FnOnce(&mut dyn Write) -> Result<u64>) -> Result<u64> {
    let head = serde_json::to_vec(header)?;
    let tmp = path.with_extension("mlrec.tmp");
    let outcome = (|| -> Result<u64> {
        let file = std::fs::File::create(&tmp).with_context(|| format!("creating {}", tmp.display()))?;
        let mut f = std::io::BufWriter::with_capacity(256 * 1024, file);
        f.write_all(MAGIC)?;
        f.write_all(&u32::try_from(head.len())?.to_le_bytes())?;
        f.write_all(&head)?;
        let size = (PREAMBLE + head.len()) as u64 + body(&mut f)?;
        f.into_inner().map_err(|e| e.into_error())?.sync_all()?;
        Ok(size)
    })();
    match outcome {
        Ok(size) => {
            std::fs::rename(&tmp, path).with_context(|| format!("renaming {} into place", tmp.display()))?;
            Ok(size)
        }
        Err(e) => {
            let _ = std::fs::remove_file(&tmp);
            Err(e)
        }
    }
}

/// Parses the preamble and the header of a recording. Returns the header and where the chunks start.
///
/// # Errors
/// Fails if the bytes are not the start of a recording.
pub fn parse_header(bytes: &[u8]) -> Result<(Value, usize)> {
    ensure!(bytes.len() >= PREAMBLE, "the file is too short to be a recording");
    ensure!(
        &bytes[..MAGIC.len()] == MAGIC,
        "the file is not a recording (bad magic)"
    );
    let n = u32::from_le_bytes(bytes[MAGIC.len()..PREAMBLE].try_into().expect("4 bytes")) as usize;
    ensure!(n <= MAX_HEADER, "the header of the recording is implausibly long");
    ensure!(bytes.len() >= PREAMBLE + n, "the file ends inside its header");
    let header: Value = serde_json::from_slice(&bytes[PREAMBLE..PREAMBLE + n]).context("the header is not JSON")?;
    ensure!(
        header.get("proto").and_then(Value::as_u64) == Some(u64::from(wire::PROTO)),
        "unsupported protocol version"
    );
    ensure!(
        header.get("hello").is_some_and(Value::is_object),
        "the header has no hello"
    );
    Ok((header, PREAMBLE + n))
}

/// Reads only the header of a recording file.
///
/// # Errors
/// Fails if the file cannot be read or is not a recording.
pub fn read_header(path: &Path) -> Result<Value> {
    let mut f = std::fs::File::open(path).with_context(|| format!("opening {}", path.display()))?;
    read_header_from(&mut f, path).map(|(h, _)| h)
}

/// The header of the recording `r` holds (read from its first byte), and the length of the header as
/// written. `path` only names it in errors.
///
/// # Errors
/// Fails if the stream is not a recording.
pub fn read_header_from<R: Read>(r: &mut R, path: &Path) -> Result<(Value, u64)> {
    let mut pre = [0u8; PREAMBLE];
    r.read_exact(&mut pre).context("reading the preamble")?;
    ensure!(
        &pre[..MAGIC.len()] == MAGIC,
        "{} is not a recording (bad magic)",
        path.display()
    );
    let n = u32::from_le_bytes(pre[MAGIC.len()..].try_into().expect("4 bytes")) as usize;
    ensure!(n <= MAX_HEADER, "the header of the recording is implausibly long");
    let mut head = vec![0u8; n];
    r.read_exact(&mut head).context("reading the header")?;
    Ok((
        serde_json::from_slice(&head).context("the header is not JSON")?,
        n as u64,
    ))
}

/// A recording read into memory.
pub struct Reader {
    /// The header.
    pub header: Value,
    /// The complete chunks, in order (offsets from the first byte after the header).
    pub chunks: Vec<ChunkRow>,
    /// Whether chunks of the index were left out because the file ends before them.
    pub truncated: bool,
    bytes: Vec<u8>,
    data_start: usize,
}

impl Reader {
    /// Opens a recording file.
    ///
    /// # Errors
    /// Fails if the file cannot be read or its header is not valid.
    pub fn open(path: &Path) -> Result<Reader> {
        let bytes = std::fs::read(path).with_context(|| format!("reading {}", path.display()))?;
        Reader::from_bytes(bytes)
    }

    /// A recording held in memory.
    ///
    /// # Errors
    /// Fails if the header is not valid or the index is out of order.
    pub fn from_bytes(bytes: Vec<u8>) -> Result<Reader> {
        let (header, data_start) = parse_header(&bytes)?;
        let index = header
            .get("index")
            .and_then(Value::as_array)
            .context("the header has no index")?;
        let end_qs: Vec<u64> = header
            .get("end_qs")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(Value::as_u64).collect())
            .unwrap_or_default();
        let avail = (bytes.len() - data_start) as u64;
        let mut chunks = Vec::new();
        let mut truncated = false;
        for (i, row) in index.iter().enumerate() {
            let r: Vec<u64> = row
                .as_array()
                .map(|a| a.iter().filter_map(Value::as_u64).collect())
                .unwrap_or_default();
            ensure!(r.len() == 3, "malformed index row {i}");
            if r[1] + r[2] > avail {
                truncated = true;
                break;
            }
            if let Some(prev) = chunks.last() {
                let prev: &ChunkRow = prev;
                ensure!(
                    r[0] >= prev.q0 && r[1] >= prev.offset + prev.length,
                    "the index is not in order"
                );
            }
            chunks.push(ChunkRow {
                q0: r[0],
                offset: r[1],
                length: r[2],
                end_q: end_qs.get(i).copied().unwrap_or(0),
            });
        }
        Ok(Reader {
            header,
            chunks,
            truncated,
            bytes,
            data_start,
        })
    }

    /// The `hello` of the recording.
    pub fn hello(&self) -> &Value {
        &self.header["hello"]
    }

    /// The messages of chunk `i`.
    ///
    /// # Errors
    /// Fails if the chunk does not exist or does not decompress.
    pub fn chunk(&self, i: usize) -> Result<Vec<Bytes>> {
        let c = self
            .chunks
            .get(i)
            .with_context(|| format!("the recording has no chunk {i}"))?;
        let at = self.data_start + c.offset as usize;
        decode_chunk(&self.bytes[at..at + c.length as usize])
    }

    /// Index of the chunk that holds quantum `q`: the last one that starts at or before it.
    pub fn chunk_of(&self, q: u64) -> usize {
        self.chunks.iter().rposition(|c| c.q0 <= q).unwrap_or(0)
    }

    /// Every message from chunk `i` on.
    ///
    /// # Errors
    /// Fails if a chunk does not decompress.
    pub fn messages_from(&self, i: usize) -> Result<Vec<Bytes>> {
        let mut out = Vec::new();
        for j in i..self.chunks.len() {
            out.extend(self.chunk(j)?);
        }
        Ok(out)
    }
}

/// The complete gzip members at the start of `data`: `(offset, length)` of each, in order. Scanning
/// stops at the first member that is incomplete or damaged.
pub fn scan_members(data: &[u8]) -> Vec<(u64, u64)> {
    let mut out = Vec::new();
    let mut at = 0usize;
    while at < data.len() {
        let rest = &data[at..];
        let mut dec = flate2::bufread::GzDecoder::new(rest);
        let mut sink = Vec::new();
        if dec.read_to_end(&mut sink).is_err() {
            break;
        }
        let left = dec.into_inner().len();
        let used = rest.len() - left;
        if used == 0 {
            break;
        }
        out.push((at as u64, used as u64));
        at += used;
    }
    out
}

/// What [`recover`] found.
#[derive(Clone, Debug)]
pub struct Recovered {
    /// Chunks kept.
    pub chunks: usize,
    /// Bytes of chunk data dropped after the last complete chunk.
    pub dropped_bytes: u64,
    /// One past the last quantum kept.
    pub end_q: u64,
    /// Size of the recording written.
    pub size: u64,
}

/// Turns a recording in progress (`dir` with [`DATA_FILE`] and [`HEADER_FILE`]) into the recording
/// `out`, keeping every complete chunk of the data file, also those written after the side header was
/// last updated.
///
/// # Errors
/// Fails if the side header is missing or not valid, or `out` cannot be written.
pub fn recover(dir: &Path, out: &Path) -> Result<Recovered> {
    let side: Value = serde_json::from_slice(
        &std::fs::read(dir.join(HEADER_FILE))
            .with_context(|| format!("reading {}", dir.join(HEADER_FILE).display()))?,
    )
    .context("the side header is not JSON")?;
    let hello = side
        .get("hello")
        .filter(|h| h.is_object())
        .context("the side header has no hello")?;
    let data = std::fs::read(dir.join(DATA_FILE)).unwrap_or_default();
    let members = scan_members(&data);
    let mut rows = Vec::new();
    for &(offset, length) in &members {
        let msgs = decode_chunk(&data[offset as usize..(offset + length) as usize])?;
        let mut q0 = None;
        let mut end_q = 0;
        for m in &msgs {
            if let Ok(Envelope::Frame {
                q0: fq, n, key, inst, ..
            }) = wire::peek(m)
            {
                if q0.is_none() {
                    ensure!(
                        key && inst == 0,
                        "chunk at offset {offset} does not start with a key frame of instrument 0"
                    );
                    q0 = Some(fq);
                }
                end_q = end_q.max(fq + u64::from(n));
            }
        }
        let Some(q0) = q0 else { break };
        rows.push(ChunkRow {
            q0,
            offset,
            length,
            end_q,
        });
    }
    let kept: u64 = rows.iter().map(|r| r.length).sum();
    let mut extra = Map::new();
    extra.insert("recovered".into(), Value::from(true));
    let head = header(hello, &rows, extra);
    let chunks: Vec<&[u8]> = rows
        .iter()
        .map(|r| &data[r.offset as usize..(r.offset + r.length) as usize])
        .collect();
    let size = write_file(out, &head, &chunks)?;
    Ok(Recovered {
        chunks: rows.len(),
        dropped_bytes: data.len() as u64 - kept,
        end_q: rows.last().map_or(0, |r| r.end_q),
        size,
    })
}

/// Largest chunk, once decompressed, that [`check_file`] accepts.
const MAX_CHUNK_PLAIN: u64 = 512 * 1024 * 1024;

/// What [`check_file`] found in a complete recording.
#[derive(Clone, Debug)]
pub struct FileCheck {
    /// The header.
    pub header: Value,
    /// Chunks read.
    pub chunks: usize,
    /// Messages read.
    pub messages: u64,
    /// One past the last quantum of the frames read.
    pub end_q: u64,
}

/// The rows of the index of a header: `(q0, offset, length)`.
///
/// # Errors
/// Fails if the header has no index or a row is malformed.
pub fn index_rows(header: &Value) -> Result<Vec<(u64, u64, u64)>> {
    let index = header
        .get("index")
        .and_then(Value::as_array)
        .context("the header has no index")?;
    index
        .iter()
        .enumerate()
        .map(|(i, row)| {
            let r: Vec<u64> = row
                .as_array()
                .map(|a| a.iter().filter_map(Value::as_u64).collect())
                .unwrap_or_default();
            ensure!(r.len() == 3, "malformed index row {i}");
            Ok((r[0], r[1], r[2]))
        })
        .collect()
}

/// Reads one compressed chunk of a recording file: `length` bytes at `offset` after the header.
///
/// # Errors
/// Fails if the file ends before the chunk.
pub fn read_chunk_at(f: &mut std::fs::File, data_start: u64, offset: u64, length: u64) -> Result<Vec<u8>> {
    use std::io::{Seek, SeekFrom};
    f.seek(SeekFrom::Start(data_start + offset))?;
    let mut buf = vec![0u8; usize::try_from(length)?];
    f.read_exact(&mut buf).context("the file ends inside a chunk")?;
    Ok(buf)
}

/// Reads a whole recording file as a player would, without holding it in memory: the header (protocol
/// version, `hello`), every chunk of the index (in order and inside the file; a truncated recording is
/// refused), each chunk decompressed and every message in it a message of the protocol, and every chunk
/// with a frame opened by a key frame of instrument `0` at the quantum the index gives.
///
/// # Errors
/// Says what is wrong with the file.
pub fn check_file(path: &Path) -> Result<FileCheck> {
    let mut f = std::fs::File::open(path).with_context(|| format!("opening {}", path.display()))?;
    let len = f.metadata()?.len();
    let (header, n) = read_header_from(&mut f, path)?;
    ensure!(
        header.get("proto").and_then(Value::as_u64) == Some(u64::from(wire::PROTO)),
        "unsupported protocol version"
    );
    ensure!(
        header.pointer("/hello/session").is_some_and(Value::is_object),
        "the header has no hello with a session"
    );
    let data_start = PREAMBLE as u64 + n;
    let rows = index_rows(&header)?;
    ensure!(!rows.is_empty(), "the recording has no chunk");
    let mut out = FileCheck {
        header: Value::Null,
        chunks: 0,
        messages: 0,
        end_q: 0,
    };
    let mut prev: Option<(u64, u64, u64)> = None;
    for (i, &(q0, offset, length)) in rows.iter().enumerate() {
        if let Some((pq, po, pl)) = prev {
            ensure!(q0 >= pq && offset >= po + pl, "the index is not in order at chunk {i}");
        }
        ensure!(
            data_start + offset + length <= len,
            "the file ends before chunk {i} of {}: it is truncated",
            rows.len()
        );
        let gz = read_chunk_at(&mut f, data_start, offset, length)?;
        let mut plain = Vec::new();
        flate2::read::GzDecoder::new(&gz[..])
            .take(MAX_CHUNK_PLAIN + 1)
            .read_to_end(&mut plain)
            .with_context(|| format!("decompressing chunk {i}"))?;
        ensure!(
            (plain.len() as u64) <= MAX_CHUNK_PLAIN,
            "chunk {i} is implausibly large"
        );
        let mut at = 0usize;
        let mut first_frame = true;
        while at < plain.len() {
            ensure!(
                at + 4 <= plain.len(),
                "chunk {i} ends in the middle of a message length"
            );
            let m = u32::from_le_bytes(plain[at..at + 4].try_into().expect("4 bytes")) as usize;
            at += 4;
            ensure!(at + m <= plain.len(), "chunk {i} ends in the middle of a message");
            let env = wire::peek(&plain[at..at + m]).with_context(|| format!("a message of chunk {i}"))?;
            if let Envelope::Frame {
                q0: fq, n, key, inst, ..
            } = env
            {
                if first_frame {
                    ensure!(
                        key && inst == 0 && fq == q0,
                        "chunk {i} does not open with a key frame of instrument 0 at quantum {q0}"
                    );
                    first_frame = false;
                }
                out.end_q = out.end_q.max(fq + u64::from(n));
            }
            out.messages += 1;
            at += m;
        }
        out.chunks += 1;
        prev = Some((q0, offset, length));
    }
    out.header = header;
    Ok(out)
}

/// A file name for the library: letters, digits, `.`, `_` and `-`, at most 96 characters, ending in
/// `.mlrec`.
///
/// # Errors
/// Fails if the name has any other character, is empty, or starts with a dot.
pub fn library_name(name: &str) -> Result<String> {
    let stem = name.strip_suffix(".mlrec").unwrap_or(name);
    ensure!(
        !stem.is_empty() && stem.len() <= 90,
        "a recording name has 1 to 90 characters"
    );
    ensure!(!stem.starts_with('.'), "a recording name does not start with a dot");
    if !stem
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
    {
        bail!("a recording name only has letters, digits, '.', '_' and '-'");
    }
    Ok(format!("{stem}.mlrec"))
}

/// The recordings of a library directory, by name.
pub fn list_library(dir: &Path) -> Vec<(String, PathBuf)> {
    let mut out: Vec<(String, PathBuf)> = std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            (name.ends_with(".mlrec") && library_name(&name).is_ok() && e.path().is_file()).then(|| (name, e.path()))
        })
        .collect();
    out.sort();
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chunks_round_trip_and_members_are_found() {
        let a = encode_chunk([&b"one"[..], &b"two"[..]]).unwrap();
        let b = encode_chunk([&b"three"[..]]).unwrap();
        assert_eq!(decode_chunk(&a).unwrap(), vec![Bytes::from("one"), Bytes::from("two")]);
        let mut data = a.clone();
        data.extend_from_slice(&b);
        assert_eq!(
            scan_members(&data),
            vec![(0, a.len() as u64), (a.len() as u64, b.len() as u64)]
        );
        // a damaged tail stops the scan after the complete members
        data.extend_from_slice(&b[..b.len() / 2]);
        assert_eq!(scan_members(&data).len(), 2);
        data.truncate(a.len() + 3);
        assert_eq!(scan_members(&data), vec![(0, a.len() as u64)]);
    }

    #[test]
    fn library_names_are_plain() {
        assert_eq!(library_name("run-1").unwrap(), "run-1.mlrec");
        assert_eq!(library_name("run_1.mlrec").unwrap(), "run_1.mlrec");
        for bad in ["", "../x", "a/b", ".hidden", "x y", "café"] {
            assert!(library_name(bad).is_err(), "{bad}");
        }
    }
}
