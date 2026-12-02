//! Tracks: the frames of one feed, one frame per quantum, as a recording (`.mlrec`, protocol §4) that can
//! be read while it is written.
//!
//! A comparison session plays two tracks on one clock: the real tape converted ([`crate::realtape`]) and
//! the simulated window, produced at full speed by a thread of its own or taken from the cache
//! ([`crate::cache`]). A [`TrackWriter`] appends gzip chunks to a part file (each chunk opens with a key
//! frame and covers at least `chunk_quanta` quanta) and publishes their index; a [`Track`] reads the chunks
//! listed so far. When the writer finishes it writes the recording (header first, then the same chunk bytes)
//! and the track switches to it: offsets are counted from the first byte after the header, so they are the
//! same in the part file and in the recording.

use crate::recording::{self, ChunkRow, PREAMBLE};
use crate::wire::{self, Envelope, Frame};
use anyhow::{bail, ensure, Context, Result};
use bytes::Bytes;
use serde_json::{Map, Value};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

/// What a track holds so far.
#[derive(Clone, Debug, Default)]
pub struct TrackIndex {
    /// The chunks written.
    pub rows: Vec<ChunkRow>,
    /// One past the last quantum of the chunks written.
    pub end_q: u64,
    /// The writer finished (or the track was opened from a recording).
    pub done: bool,
    /// The writer failed.
    pub error: Option<String>,
    /// The file the chunks are in, and the offset of the first chunk byte in it.
    pub path: PathBuf,
    /// Offset of the chunk bytes in [`TrackIndex::path`].
    pub base: u64,
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

/// Reads a track, finished or being written.
#[derive(Clone)]
pub struct Track {
    index: Arc<Mutex<TrackIndex>>,
    file: Arc<Mutex<Option<(PathBuf, File)>>>,
    /// The header of the recording (for a track being written, the one it will have, without index).
    pub header: Arc<Mutex<Value>>,
}

impl Track {
    /// A finished recording.
    ///
    /// # Errors
    /// Fails if the file is not a recording.
    pub fn open(path: &Path) -> Result<Track> {
        // one handle for the header and every chunk: a file renamed over this path later (a new simulation of
        // the same world in the cache) is not read with this header
        let mut file = File::open(path).with_context(|| format!("opening {}", path.display()))?;
        // `n`: the length of the header as written (a re-encoding of it need not have the same)
        let (header, n) = recording::read_header_from(&mut file, path)?;
        let index = header["index"].as_array().context("the recording has no index")?;
        let end_qs: Vec<u64> = header["end_qs"]
            .as_array()
            .map(|a| a.iter().filter_map(Value::as_u64).collect())
            .unwrap_or_default();
        let mut rows = Vec::new();
        for (i, r) in index.iter().enumerate() {
            let r: Vec<u64> = r
                .as_array()
                .map(|a| a.iter().filter_map(Value::as_u64).collect())
                .unwrap_or_default();
            ensure!(r.len() == 3, "malformed index row {i}");
            rows.push(ChunkRow {
                q0: r[0],
                offset: r[1],
                length: r[2],
                end_q: end_qs.get(i).copied().context("the recording has no end_qs")?,
            });
        }
        let end_q = header["end_q"].as_u64().unwrap_or(0);
        Ok(Track {
            index: Arc::new(Mutex::new(TrackIndex {
                rows,
                end_q,
                done: true,
                error: None,
                path: path.to_path_buf(),
                base: PREAMBLE as u64 + n,
            })),
            file: Arc::new(Mutex::new(Some((path.to_path_buf(), file)))),
            header: Arc::new(Mutex::new(header)),
        })
    }

    /// The index now.
    pub fn index(&self) -> TrackIndex {
        lock(&self.index).clone()
    }

    /// Marks the track as failed (its writer is gone): readers report `message`.
    pub fn set_error(&self, message: &str) {
        let mut ix = lock(&self.index);
        if ix.error.is_none() {
            ix.error = Some(message.to_string());
        }
    }

    /// One past the last quantum readable now.
    pub fn end_q(&self) -> u64 {
        lock(&self.index).end_q
    }

    /// The `hello` of the recording.
    pub fn hello(&self) -> Value {
        lock(&self.header)["hello"].clone()
    }

    /// The frames of chunk `i` of the index, decoded.
    ///
    /// # Errors
    /// Fails if the chunk does not exist yet or cannot be read.
    pub fn chunk(&self, i: usize) -> Result<Vec<Frame>> {
        let (row, path, base) = {
            let ix = lock(&self.index);
            let row = *ix
                .rows
                .get(i)
                .with_context(|| format!("the track has no chunk {i} yet"))?;
            (row, ix.path.clone(), ix.base)
        };
        let mut slot = lock(&self.file);
        if slot.as_ref().is_none_or(|(p, _)| *p != path) {
            let f = File::open(&path).with_context(|| format!("opening {}", path.display()))?;
            *slot = Some((path, f));
        }
        let (_, f) = slot.as_mut().expect("opened above");
        f.seek(SeekFrom::Start(base + row.offset))?;
        let mut gz = vec![0u8; row.length as usize];
        f.read_exact(&mut gz).context("reading a chunk of a track")?;
        drop(slot);
        recording::decode_chunk(&gz)?
            .iter()
            .filter(|m| matches!(wire::peek(m), Ok(Envelope::Frame { .. })))
            .map(|m| wire::decode_frame(m))
            .collect()
    }

    /// Index of the chunk that holds quantum `q`, if it is written.
    pub fn chunk_of(&self, q: u64) -> Option<usize> {
        let ix = lock(&self.index);
        ix.rows
            .iter()
            .rposition(|r| r.q0 <= q)
            .filter(|&i| ix.rows[i].end_q > q)
    }
}

/// Writes a track. See the module documentation.
pub struct TrackWriter {
    part: PathBuf,
    file: std::io::BufWriter<File>,
    data_len: u64,
    pending: Vec<Bytes>,
    chunk_q0: Option<u64>,
    pending_end_q: u64,
    next_q: Option<u64>,
    chunk_quanta: u64,
    track: Track,
}

impl TrackWriter {
    /// A writer into the part file `part` (created, or truncated), and the track that reads it. `hello` is
    /// the description of the recording it will become.
    ///
    /// # Errors
    /// Fails if the file cannot be created.
    pub fn create(part: &Path, hello: Value, chunk_quanta: u64) -> Result<(TrackWriter, Track)> {
        if let Some(d) = part.parent() {
            std::fs::create_dir_all(d).with_context(|| format!("creating {}", d.display()))?;
        }
        let file = File::create(part).with_context(|| format!("creating {}", part.display()))?;
        let mut header = Map::new();
        header.insert("hello".into(), hello);
        let track = Track {
            index: Arc::new(Mutex::new(TrackIndex {
                path: part.to_path_buf(),
                ..TrackIndex::default()
            })),
            file: Arc::new(Mutex::new(None)),
            header: Arc::new(Mutex::new(Value::Object(header))),
        };
        Ok((
            TrackWriter {
                part: part.to_path_buf(),
                file: std::io::BufWriter::new(file),
                data_len: 0,
                pending: Vec::new(),
                chunk_q0: None,
                pending_end_q: 0,
                next_q: None,
                chunk_quanta: chunk_quanta.max(1),
                track: track.clone(),
            },
            track,
        ))
    }

    /// Replaces the description of the recording.
    pub fn set_hello(&self, hello: Value) {
        lock(&self.track.header)["hello"] = hello;
    }

    fn cut(&mut self) -> Result<()> {
        let Some(q0) = self.chunk_q0 else { return Ok(()) };
        if self.pending.is_empty() {
            return Ok(());
        }
        let gz = recording::encode_chunk(self.pending.iter().map(|b| &b[..]))?;
        self.file.write_all(&gz)?;
        self.file.flush()?;
        let row = ChunkRow {
            q0,
            offset: self.data_len,
            length: gz.len() as u64,
            end_q: self.pending_end_q,
        };
        self.data_len += row.length;
        self.pending.clear();
        let mut ix = lock(&self.track.index);
        ix.rows.push(row);
        ix.end_q = row.end_q;
        Ok(())
    }

    /// Appends the frame of the next quantum. The first frame and the frame that opens a chunk must be key
    /// frames.
    ///
    /// # Errors
    /// Fails if the frame does not follow the previous one, the first is not a key frame, or the file
    /// cannot be written.
    pub fn push(&mut self, f: &Frame) -> Result<()> {
        if let Some(n) = self.next_q {
            ensure!(f.q0 == n, "frame of quantum {} does not follow quantum {}", f.q0, n - 1);
        } else {
            ensure!(f.is_key(), "a track starts with a key frame");
        }
        if f.is_key() {
            match self.chunk_q0 {
                None => self.chunk_q0 = Some(f.q0),
                Some(c0) if f.q0 >= c0 + self.chunk_quanta => {
                    self.cut()?;
                    self.chunk_q0 = Some(f.q0);
                }
                Some(_) => {}
            }
        }
        self.pending.push(Bytes::from(wire::encode_frame(f)?));
        self.pending_end_q = f.q0 + u64::from(f.n);
        self.next_q = Some(self.pending_end_q);
        Ok(())
    }

    /// Bytes of chunks written so far.
    pub fn bytes(&self) -> u64 {
        self.data_len
    }

    /// Writes the last chunk and the recording `out` (with `extra` in its header), removes the part file and
    /// switches the track to the recording. Returns the size of the recording.
    ///
    /// # Errors
    /// Fails if a file cannot be written; the track then reports the error.
    pub fn finish(mut self, out: &Path, extra: Map<String, Value>) -> Result<u64> {
        let outcome = (|| -> Result<u64> {
            self.cut()?;
            self.file.flush()?;
            let (rows, hello) = {
                let ix = lock(&self.track.index);
                (ix.rows.clone(), lock(&self.track.header)["hello"].clone())
            };
            ensure!(!rows.is_empty(), "the track has no frame");
            let head = recording::header(&hello, &rows, extra);
            let part = self.part.clone();
            let len = self.data_len;
            let size = recording::write_file_with(out, &head, |w| {
                let mut f = File::open(&part)?;
                let copied = std::io::copy(&mut (&mut f).take(len), w)?;
                ensure!(copied == len, "the part file is shorter than its index");
                Ok(copied)
            })?;
            let head_len = serde_json::to_vec(&head)?.len() as u64;
            {
                let mut ix = lock(&self.track.index);
                ix.path = out.to_path_buf();
                ix.base = PREAMBLE as u64 + head_len;
                ix.done = true;
            }
            *lock(&self.track.header) = head;
            Ok(size)
        })();
        let _ = std::fs::remove_file(&self.part);
        if let Err(e) = &outcome {
            lock(&self.track.index).error = Some(format!("{e:#}"));
        }
        outcome
    }

    /// Gives up: the track reports `message` and the part file is removed.
    pub fn fail(self, message: &str) {
        lock(&self.track.index).error = Some(message.to_string());
        let _ = std::fs::remove_file(&self.part);
    }
}

/// Merges consecutive frames of one feed into one: `l1` rows appended, the `k` of book and flow rows
/// shifted by the quanta before them, trades and prints appended, the slow block of the last frame. Only the
/// first may be a key frame; only the last may carry a slow block.
///
/// # Errors
/// Fails if the frames are not consecutive, a later one is a key frame, an earlier one has a slow block, or
/// the merged frame would hold more quanta than a `u16` offset can address.
pub fn merge(frames: Vec<Frame>) -> Result<Frame> {
    let mut it = frames.into_iter();
    let Some(mut out) = it.next() else {
        bail!("nothing to merge")
    };
    for f in it {
        ensure!(f.feed == out.feed, "frames of different feeds");
        ensure!(
            f.q0 == out.q0 + u64::from(out.n),
            "frame of quantum {} does not follow [{}, {})",
            f.q0,
            out.q0,
            out.q0 + u64::from(out.n)
        );
        ensure!(!f.is_key(), "a key frame starts a frame of its own");
        ensure!(out.slow.is_none(), "a slow block ends a frame");
        let shift = u16::try_from(out.n).context("too many quanta in one frame")?;
        let cat = |a: &mut wire::Bin, b: &wire::Bin| a.0.extend_from_slice(&b.0);
        cat(&mut out.l1.bb_i32, &f.l1.bb_i32);
        cat(&mut out.l1.bq_f64, &f.l1.bq_f64);
        cat(&mut out.l1.ba_i32, &f.l1.ba_i32);
        cat(&mut out.l1.aq_f64, &f.l1.aq_f64);
        let shifted = |k: &wire::Bin| -> Result<wire::Bin> {
            let ks = wire::col::<u16>(k)?;
            let mut v = Vec::with_capacity(ks.len());
            for x in ks {
                v.push(x.checked_add(shift).context("too many quanta in one frame")?);
            }
            Ok(wire::bin(v))
        };
        if let Some(b) = f.book {
            let ob = out.book.get_or_insert_with(Default::default);
            cat(&mut ob.k_u16, &shifted(&b.k_u16)?);
            cat(&mut ob.s_i8, &b.s_i8);
            cat(&mut ob.p_i32, &b.p_i32);
            cat(&mut ob.q_f64, &b.q_f64);
        }
        if let Some(t) = f.tr {
            let ot = out.tr.get_or_insert_with(Default::default);
            cat(&mut ot.ts_f64, &t.ts_f64);
            cat(&mut ot.p_i32, &t.p_i32);
            cat(&mut ot.q_f64, &t.q_f64);
            cat(&mut ot.a_i8, &t.a_i8);
            cat(&mut ot.tg_u8, &t.tg_u8);
            cat(&mut ot.mg_u8, &t.mg_u8);
            cat(&mut ot.pb_i32, &t.pb_i32);
            cat(&mut ot.pa_i32, &t.pa_i32);
            cat(&mut ot.fl_u8, &t.fl_u8);
        }
        if let Some(r) = f.refs {
            let or = out.refs.get_or_insert_with(Default::default);
            cat(&mut or.ts_f64, &r.ts_f64);
            cat(&mut or.p_i32, &r.p_i32);
            cat(&mut or.s_i8, &r.s_i8);
        }
        if let Some(fl) = f.flow {
            let of = out.flow.get_or_insert_with(Default::default);
            cat(&mut of.k_u16, &shifted(&fl.k_u16)?);
            cat(&mut of.g_u8, &fl.g_u8);
            cat(&mut of.kind_u8, &fl.kind_u8);
            cat(&mut of.c_u32, &fl.c_u32);
        }
        out.slow = f.slow;
        out.n += f.n;
        out.due_ms = f.due_ms.or(out.due_ms);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::wire::{bin, BookRows, Trades, L1};

    fn frame(q0: u64, key: bool, rows: &[(i8, i32, f64)]) -> Frame {
        let mut f = Frame {
            t: "f".into(),
            feed: 0,
            q0,
            n: 1,
            l1: L1 {
                bb_i32: bin([q0 as i32]),
                bq_f64: bin([1.0]),
                ba_i32: bin([q0 as i32 + 1]),
                aq_f64: bin([2.0]),
            },
            ..Frame::default()
        };
        if key || !rows.is_empty() {
            f.book = Some(BookRows {
                key: key.then_some(true),
                k_u16: bin(rows.iter().map(|_| 0u16)),
                s_i8: bin(rows.iter().map(|r| r.0)),
                p_i32: bin(rows.iter().map(|r| r.1)),
                q_f64: bin(rows.iter().map(|r| r.2)),
            });
        }
        f.tr = Some(Trades {
            ts_f64: bin([q0 as f64 * 1e8]),
            p_i32: bin([0i32]),
            q_f64: bin([1.0]),
            a_i8: bin([1i8]),
            tg_u8: bin([255u8]),
            mg_u8: bin([255u8]),
            pb_i32: bin([0i32]),
            pa_i32: bin([1i32]),
            fl_u8: bin([0u8]),
        });
        f
    }

    #[test]
    fn frames_merge_with_shifted_offsets() {
        let m = merge(vec![
            frame(10, true, &[(1, 5, 1.0), (-1, 6, 2.0)]),
            frame(11, false, &[]),
            frame(12, false, &[(1, 5, 0.0)]),
        ])
        .unwrap();
        assert_eq!((m.q0, m.n, m.is_key()), (10, 3, true));
        let b = m.book.as_ref().unwrap();
        assert_eq!(wire::col::<u16>(&b.k_u16).unwrap(), vec![0, 0, 2]);
        assert_eq!(wire::col::<i32>(&m.l1.bb_i32).unwrap(), vec![10, 11, 12]);
        assert_eq!(wire::col::<f64>(&m.tr.as_ref().unwrap().ts_f64).unwrap().len(), 3);
        assert!(merge(vec![frame(10, false, &[]), frame(12, false, &[])]).is_err());
        assert!(merge(vec![frame(10, false, &[]), frame(11, true, &[])]).is_err());
    }

    #[test]
    fn a_track_is_read_while_written_and_after() {
        let dir = std::env::temp_dir().join(format!("mldash-track-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let hello = serde_json::json!({"t": "hello", "session": {"feeds": []}});
        let (mut w, t) = TrackWriter::create(&dir.join("x.part"), hello, 10).unwrap();
        assert!(
            w.push(&frame(0, false, &[])).is_err(),
            "a track starts with a key frame"
        );
        for q in 0..25u64 {
            w.push(&frame(q, q % 5 == 0, &[(1, q as i32, 1.0)])).unwrap();
        }
        // chunks cut at the key frames 10 and 20; the one from 20 is still pending
        let ix = t.index();
        assert_eq!(
            ix.rows.iter().map(|r| (r.q0, r.end_q)).collect::<Vec<_>>(),
            vec![(0, 10), (10, 20)]
        );
        assert_eq!(t.chunk_of(15), Some(1));
        assert_eq!(t.chunk_of(22), None);
        let c = t.chunk(1).unwrap();
        assert_eq!(c.len(), 10);
        assert!(c[0].is_key() && c[0].q0 == 10);
        let out = dir.join("x.mlrec");
        w.finish(&out, Map::new()).unwrap();
        assert!(!dir.join("x.part").exists());
        let ix = t.index();
        assert!(ix.done);
        assert_eq!(ix.end_q, 25);
        assert_eq!(t.chunk(2).unwrap().len(), 5);
        // the recording reads as any other, and as a track
        let r = recording::Reader::open(&out).unwrap();
        assert_eq!(r.chunks.len(), 3);
        let t2 = Track::open(&out).unwrap();
        // another recording renamed over the path (a new simulation of the same world in the cache) before
        // the track reads a chunk: the track goes on reading the file it opened, with its own header
        let hello2 = serde_json::json!({"t": "hello", "session": {"feeds": [], "other": true}});
        let (mut w2, _) = TrackWriter::create(&dir.join("y.part"), hello2, 3).unwrap();
        for q in 0..40u64 {
            w2.push(&frame(q, q % 2 == 0, &[(-1, 100 + q as i32, 2.0)])).unwrap();
        }
        w2.finish(&dir.join("y.mlrec"), Map::new()).unwrap();
        std::fs::rename(dir.join("y.mlrec"), &out).unwrap();
        assert_eq!(t2.chunk(1).unwrap(), c);
        assert_eq!(t2.end_q(), 25);
        assert_ne!(Track::open(&out).unwrap().chunk(1).unwrap(), c);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
