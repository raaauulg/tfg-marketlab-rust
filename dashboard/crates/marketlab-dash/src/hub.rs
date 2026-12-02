//! The hub of a session: where its encoded messages are published, recorded and handed to clients.
//!
//! * Every message goes to a broadcast channel of encoded bytes. Each receiver has a bounded view of it:
//!   a client that falls behind loses messages ([`tokio::sync::broadcast`] reports how many) and never
//!   slows the publisher down.
//! * The session records while it runs: messages are kept in memory from the key frame that opens the
//!   current chunk; when a key frame arrives at least [`HubOptions::chunk_quanta`] quanta later, the
//!   messages before it are compressed into a chunk, appended to the chunk file and indexed in the side
//!   header (see [`crate::recording`]). Messages before the first key frame are not recorded.
//! * A client that joins takes, under the same lock the publisher holds, the chunks it needs, the
//!   messages not yet in a chunk and a receiver of the channel: what it gets is the history followed by
//!   the live stream, with nothing lost or repeated in between.
//! * Chunks are cut only at key frames of instrument `0` (protocol §2.5, §4): the frames of another instrument
//!   follow those of instrument `0` for the same quanta, and their key frames may fall anywhere.
//! * The hub keeps the `phase` events published (protocol §2.5) and repeats the last one of every instrument
//!   where a client may start: at the head of every chunk but the first, after every `hello` it publishes, and
//!   when a comparison session jumps ([`Hub::repeat_phases`]). Nothing is repeated while no phase was announced.

use crate::recording::{self, ChunkRow, DATA_FILE, HEADER_FILE};
use crate::wire::{self, Envelope, PhaseKey};
use anyhow::{Context, Result};
use bytes::Bytes;
use serde_json::{Map, Value};
use std::fs::{File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use tokio::sync::broadcast;

/// One published message.
#[derive(Clone, Debug)]
pub struct Msg {
    /// The encoded message.
    pub bytes: Bytes,
    /// Its envelope.
    pub env: Envelope,
}

/// Options of a hub.
#[derive(Clone, Debug)]
pub struct HubOptions {
    /// Messages each receiver can fall behind before it loses some.
    pub capacity: usize,
    /// A chunk is cut at the first key frame at least this many quanta after the start of the chunk.
    pub chunk_quanta: u64,
    /// Bytes of compressed chunks after which the session stops recording.
    pub max_bytes: u64,
}

impl Default for HubOptions {
    fn default() -> Self {
        HubOptions {
            capacity: 1024,
            chunk_quanta: 100,
            max_bytes: 1 << 30,
        }
    }
}

/// State of the recording of a session.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RecState {
    /// Recording.
    On,
    /// Stopped because the size limit was reached.
    Full,
    /// Stopped after a write error.
    Failed(String),
    /// Closed (the session ended and its last chunk was written).
    Closed,
}

impl RecState {
    /// Short name for the API.
    pub fn name(&self) -> &'static str {
        match self {
            RecState::On => "recording",
            RecState::Full => "full",
            RecState::Failed(_) => "failed",
            RecState::Closed => "closed",
        }
    }
}

/// Counters of a hub.
#[derive(Clone, Debug, Default)]
pub struct HubStats {
    /// Messages published.
    pub messages: u64,
    /// Bytes published.
    pub bytes: u64,
    /// Frames published.
    pub frames: u64,
    /// Compressed bytes recorded.
    pub recorded_bytes: u64,
    /// Chunks recorded.
    pub chunks: usize,
    /// One past the last quantum published.
    pub end_q: u64,
}

struct Inner {
    hello: Bytes,
    hello_value: Value,
    /// Every `hello` published after the first, with the quantum from which it describes the stream.
    hellos: Vec<(u64, Bytes)>,
    /// The first `hello`.
    first_hello: Bytes,
    tx: broadcast::Sender<Msg>,
    pending: Vec<Msg>,
    /// First quantum of the chunk being collected (`None` before the first key frame).
    chunk_q0: Option<u64>,
    pending_end_q: u64,
    rows: Vec<ChunkRow>,
    data: Option<File>,
    data_len: u64,
    rec: RecState,
    stats: HubStats,
    /// Every `phase` event published, in the order it was published (they are few).
    phases: Vec<(PhaseKey, Bytes)>,
}

impl Inner {
    /// The `phase` events in force, one per feed and instrument that announced one, in the order of (feed,
    /// instrument): the last one published, or, with `until_ns`, the latest announced at or before it.
    fn phases_in_force(&self, until_ns: Option<i64>) -> Vec<Msg> {
        let mut last: std::collections::BTreeMap<(u8, u8), (i64, &Bytes)> = std::collections::BTreeMap::new();
        for (k, b) in &self.phases {
            if until_ns.is_some_and(|u| k.ts > u) {
                continue;
            }
            let e = last.entry((k.feed, k.inst)).or_insert((k.ts, b));
            if until_ns.is_none() || k.ts >= e.0 {
                *e = (k.ts, b);
            }
        }
        last.into_values()
            .map(|(_, b)| Msg {
                bytes: b.clone(),
                env: Envelope::Event,
            })
            .collect()
    }
}

/// The state of the recording at one instant, for a save that runs off the simulation thread.
#[derive(Debug)]
pub struct Snapshot {
    rows: Vec<ChunkRow>,
    pending: Vec<Msg>,
    q0: Option<u64>,
    pending_end_q: u64,
    data_len: u64,
}

/// What a joining client gets before the live stream.
#[derive(Debug)]
pub enum HistPart {
    /// A chunk on disk.
    Chunk(ChunkRow),
    /// Messages not yet in a chunk.
    Mem(Vec<Msg>),
}

/// The hub of a session. See the module documentation.
pub struct Hub {
    inner: Mutex<Inner>,
    key_request: AtomicBool,
    dir: PathBuf,
    opts: HubOptions,
}

impl Hub {
    /// A hub that records into `dir` (created if needed).
    ///
    /// # Errors
    /// Fails if the directory or its files cannot be created.
    pub fn new(dir: &Path, hello_value: Value, hello: Bytes, opts: HubOptions) -> Result<Hub> {
        std::fs::create_dir_all(dir).with_context(|| format!("creating {}", dir.display()))?;
        let data = OpenOptions::new()
            .create(true)
            .truncate(true)
            .write(true)
            .open(dir.join(DATA_FILE))
            .with_context(|| format!("creating {}", dir.join(DATA_FILE).display()))?;
        let (tx, _) = broadcast::channel(opts.capacity.max(1));
        let hub = Hub {
            inner: Mutex::new(Inner {
                first_hello: hello.clone(),
                hello,
                hello_value,
                hellos: Vec::new(),
                tx,
                pending: Vec::new(),
                chunk_q0: None,
                pending_end_q: 0,
                rows: Vec::new(),
                data: Some(data),
                data_len: 0,
                rec: RecState::On,
                stats: HubStats::default(),
                phases: Vec::new(),
            }),
            key_request: AtomicBool::new(false),
            dir: dir.to_path_buf(),
            opts,
        };
        {
            let inner = hub.lock();
            hub.write_side_header(&inner)?;
        }
        Ok(hub)
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// The directory the hub records into.
    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// The encoded `hello`.
    pub fn hello(&self) -> Bytes {
        self.lock().hello.clone()
    }

    /// Replaces the `hello` without publishing it (the same description with more detail, as the action
    /// log at the end of a session): it also replaces the last one of the history.
    pub fn set_hello(&self, value: Value, bytes: Bytes) {
        let mut inner = self.lock();
        inner.hello_value = value;
        inner.hello = bytes.clone();
        match inner.hellos.last_mut() {
            Some(last) => last.1 = bytes,
            None => inner.first_hello = bytes,
        }
    }

    /// Publishes a new `hello` (the description of the session changed: a feed was added or dropped, a
    /// world was swapped) that describes the stream from quantum `from_q` on: it becomes the `hello` of
    /// the hub and goes out, and into the recording, as a message, followed by the phases in force.
    pub fn publish_hello(&self, value: Value, bytes: Bytes, from_q: u64) {
        let mut inner = self.lock();
        inner.hello_value = value;
        inner.hello = bytes.clone();
        inner.hellos.push((from_q, bytes.clone()));
        self.publish_locked(
            &mut inner,
            Msg {
                bytes,
                env: Envelope::Hello,
            },
        );
        for m in inner.phases_in_force(None) {
            self.send_again(&mut inner, m);
        }
    }

    /// The `phase` events in force now (the last one of every instrument that announced one), for a client
    /// that gets no history before the live stream.
    pub fn phases_in_force(&self) -> Vec<Bytes> {
        self.lock().phases_in_force(None).into_iter().map(|m| m.bytes).collect()
    }

    /// Publishes again, to every receiver and into the recording, the `phase` events in force at `until_ns`:
    /// the latest one announced at or before it, for every instrument that announced one (a comparison session
    /// jumped there, and its clients have cleared their phases). Nothing when no phase was announced.
    pub fn repeat_phases(&self, until_ns: i64) {
        let mut inner = self.lock();
        for m in inner.phases_in_force(Some(until_ns)) {
            self.send_again(&mut inner, m);
        }
    }

    /// Sends a message that was published before (a `phase` event in force) and records it, without counting it
    /// as a new one.
    fn send_again(&self, inner: &mut Inner, msg: Msg) {
        if inner.rec == RecState::On {
            inner.pending.push(msg.clone());
        }
        let _ = inner.tx.send(msg);
    }

    /// The `hello` that describes the stream at quantum `q`: the last one published at or before it.
    pub fn hello_at(&self, q: u64) -> Bytes {
        let inner = self.lock();
        inner
            .hellos
            .iter()
            .rev()
            .find(|(q0, _)| *q0 <= q)
            .map_or_else(|| inner.first_hello.clone(), |(_, b)| b.clone())
    }

    /// Asks the publisher for a key frame (a client fell behind).
    pub fn request_key(&self) {
        self.key_request.store(true, Ordering::Relaxed);
    }

    /// Takes a pending request for a key frame.
    pub fn take_key_request(&self) -> bool {
        self.key_request.swap(false, Ordering::Relaxed)
    }

    /// Counters.
    pub fn stats(&self) -> HubStats {
        self.lock().stats.clone()
    }

    /// State of the recording.
    pub fn rec_state(&self) -> RecState {
        self.lock().rec.clone()
    }

    /// Number of live receivers.
    pub fn receivers(&self) -> usize {
        self.lock().tx.receiver_count()
    }

    fn write_side_header(&self, inner: &Inner) -> Result<()> {
        let mut extra = Map::new();
        extra.insert("in_progress".into(), Value::from(true));
        let head = recording::header(&inner.hello_value, &inner.rows, extra);
        let tmp = self.dir.join(format!("{HEADER_FILE}.tmp"));
        std::fs::write(&tmp, serde_json::to_vec(&head)?)?;
        std::fs::rename(&tmp, self.dir.join(HEADER_FILE))?;
        Ok(())
    }

    /// Compresses the pending messages into a chunk and appends it to the chunk file.
    fn cut(&self, inner: &mut Inner) {
        let Some(q0) = inner.chunk_q0 else { return };
        if inner.pending.is_empty() || inner.rec != RecState::On {
            return;
        }
        let outcome = (|| -> Result<Option<ChunkRow>> {
            let gz = recording::encode_chunk(inner.pending.iter().map(|m| &m.bytes[..]))?;
            if inner.data_len + gz.len() as u64 > self.opts.max_bytes {
                return Ok(None);
            }
            let f = inner.data.as_mut().context("the chunk file is closed")?;
            f.write_all(&gz)?;
            f.flush()?;
            Ok(Some(ChunkRow {
                q0,
                offset: inner.data_len,
                length: gz.len() as u64,
                end_q: inner.pending_end_q,
            }))
        })();
        inner.pending.clear();
        inner.pending_end_q = 0;
        match outcome {
            Ok(Some(row)) => {
                inner.data_len += row.length;
                inner.stats.recorded_bytes = inner.data_len;
                inner.rows.push(row);
                inner.stats.chunks = inner.rows.len();
                if let Err(e) = self.write_side_header(inner) {
                    inner.rec = RecState::Failed(format!("{e:#}"));
                }
            }
            Ok(None) => inner.rec = RecState::Full,
            Err(e) => inner.rec = RecState::Failed(format!("{e:#}")),
        }
        if inner.rec != RecState::On {
            inner.chunk_q0 = None;
        }
    }

    /// Publishes one message: records it and sends it to every receiver.
    pub fn publish(&self, msg: Msg) {
        let mut inner = self.lock();
        self.publish_locked(&mut inner, msg);
    }

    fn publish_locked(&self, inner: &mut Inner, msg: Msg) {
        inner.stats.messages += 1;
        inner.stats.bytes += msg.bytes.len() as u64;
        if msg.env == Envelope::Event {
            if let Some(k) = wire::peek_phase(&msg.bytes) {
                inner.phases.push((k, msg.bytes.clone()));
            }
        }
        if let Envelope::Frame { q0, n, key, inst, .. } = msg.env {
            inner.stats.frames += 1;
            inner.stats.end_q = inner.stats.end_q.max(q0 + u64::from(n));
            // only a key frame of instrument 0 opens a chunk: the frames of the other instruments for the same
            // quanta follow it
            if key && inst == 0 && inner.rec == RecState::On {
                match inner.chunk_q0 {
                    None => inner.chunk_q0 = Some(q0),
                    Some(c0) if q0 >= c0 + self.opts.chunk_quanta => {
                        self.cut(inner);
                        if inner.rec == RecState::On {
                            inner.chunk_q0 = Some(q0);
                            // the chunk opens with the phases in force, so that playback can start there
                            let heads = inner.phases_in_force(None);
                            inner.pending.extend(heads);
                        }
                    }
                    Some(_) => {}
                }
            }
            if inner.chunk_q0.is_some() {
                inner.pending_end_q = inner.pending_end_q.max(q0 + u64::from(n));
            }
        }
        // before the first key frame only events are kept (they open the first chunk); a frame that is not
        // a key frame cannot start a recording
        let keep = inner.chunk_q0.is_some() || !matches!(msg.env, Envelope::Frame { .. });
        if keep && inner.rec == RecState::On {
            inner.pending.push(msg.clone());
        }
        // an error only means that nobody listens
        let _ = inner.tx.send(msg);
    }

    /// Starts the recording and the history again at quantum `q` (a comparison session jumped, forwards
    /// or backwards): what was collected is written out as a chunk, then the index is emptied and the next
    /// key frame opens the first chunk of the new history. The chunk file keeps its bytes (a save copies
    /// from the first chunk of the index); clients connected get the live stream as before.
    pub fn restart(&self, q: u64) {
        let mut inner = self.lock();
        self.cut(&mut inner);
        inner.rows.clear();
        inner.pending.clear();
        inner.pending_end_q = 0;
        inner.chunk_q0 = None;
        inner.stats.chunks = 0;
        inner.stats.end_q = q;
        if let Err(e) = self.write_side_header(&inner) {
            inner.rec = RecState::Failed(format!("{e:#}"));
        }
    }

    /// Writes the last chunk and closes the recording; later messages are still broadcast.
    pub fn finish(&self) {
        let mut inner = self.lock();
        self.cut(&mut inner);
        if inner.rec == RecState::On {
            inner.rec = RecState::Closed;
        }
        inner.data = None;
    }

    /// History from the chunk that holds quantum `from_q` (or everything kept in memory when `from_q`
    /// lies after the last chunk), a receiver of the live stream that continues it, and the `hello` that
    /// describes the stream where the history starts (later ones come within it).
    pub fn subscribe(&self, from_q: u64) -> (Vec<HistPart>, broadcast::Receiver<Msg>, Bytes) {
        let inner = self.lock();
        let rx = inner.tx.subscribe();
        let mut parts = Vec::new();
        let pending_q0 = inner.chunk_q0.filter(|_| !inner.pending.is_empty());
        let mut start_q = inner.stats.end_q;
        if pending_q0.is_none_or(|p0| from_q < p0) {
            let first = inner.rows.iter().rposition(|r| r.q0 <= from_q).unwrap_or(0);
            if let Some(r) = inner.rows.get(first) {
                start_q = r.q0;
            }
            parts.extend(inner.rows.iter().skip(first).copied().map(HistPart::Chunk));
        }
        if !inner.pending.is_empty() {
            if parts.is_empty() {
                start_q = pending_q0.unwrap_or(start_q);
            }
            parts.push(HistPart::Mem(inner.pending.clone()));
        }
        let hello = inner
            .hellos
            .iter()
            .rev()
            .find(|(q0, _)| *q0 <= start_q)
            .map_or_else(|| inner.first_hello.clone(), |(_, b)| b.clone());
        (parts, rx, hello)
    }

    /// A receiver of the live stream only.
    pub fn receiver(&self) -> broadcast::Receiver<Msg> {
        self.lock().tx.subscribe()
    }

    /// Reads a recorded chunk.
    ///
    /// # Errors
    /// Fails if the chunk cannot be read or decompressed.
    pub fn read_chunk(&self, row: &ChunkRow) -> Result<Vec<Msg>> {
        let mut f = File::open(self.dir.join(DATA_FILE))?;
        f.seek(SeekFrom::Start(row.offset))?;
        let mut gz = vec![0u8; row.length as usize];
        f.read_exact(&mut gz)?;
        recording::decode_chunk(&gz)?
            .into_iter()
            .map(|bytes| {
                Ok(Msg {
                    env: crate::wire::peek(&bytes)?,
                    bytes,
                })
            })
            .collect()
    }

    /// What a saved recording needs, taken at once under the lock: the chunks written so far (by their
    /// length in the chunk file, which may grow afterwards) and the messages not yet in a chunk. Cheap:
    /// the messages are shared, not copied.
    pub fn snapshot(&self) -> Snapshot {
        let inner = self.lock();
        Snapshot {
            rows: inner.rows.clone(),
            pending: inner.pending.clone(),
            q0: inner.chunk_q0,
            pending_end_q: inner.pending_end_q,
            data_len: inner.data_len,
        }
    }

    /// Writes what was recorded so far, plus the messages not yet in a chunk, as the recording `out`,
    /// with `hello` in its header. Returns the size of the file.
    ///
    /// # Errors
    /// Fails if the chunk file cannot be read or `out` cannot be written.
    pub fn save(&self, out: &Path, hello: &Value, extra: Map<String, Value>) -> Result<u64> {
        self.save_snapshot(self.snapshot(), out, hello, extra)
    }

    /// Writes a [`Snapshot`] as the recording `out` (see [`Hub::save`]). It does not take the lock: the
    /// simulation goes on while the chunk file is copied, in blocks, into the recording.
    ///
    /// # Errors
    /// Fails if the chunk file cannot be read or `out` cannot be written.
    pub fn save_snapshot(&self, snap: Snapshot, out: &Path, hello: &Value, extra: Map<String, Value>) -> Result<u64> {
        let Snapshot {
            mut rows,
            pending,
            q0,
            pending_end_q,
            data_len,
        } = snap;
        let mut tail = Vec::new();
        if !pending.is_empty() {
            // a session that failed before its first key frame still keeps its events
            tail = recording::encode_chunk(pending.iter().map(|m| &m.bytes[..]))?;
            rows.push(ChunkRow {
                q0: q0.unwrap_or(0),
                offset: data_len,
                length: tail.len() as u64,
                end_q: pending_end_q,
            });
        }
        // after a restart the index starts further into the chunk file: copy from there
        let base = rows.first().map_or(data_len, |r| r.offset).min(data_len);
        for r in &mut rows {
            r.offset -= base;
        }
        let head = recording::header(hello, &rows, extra);
        let data = self.dir.join(DATA_FILE);
        recording::write_file_with(out, &head, |w| {
            let len = data_len - base;
            if len > 0 {
                let mut f = File::open(&data).with_context(|| format!("opening {}", data.display()))?;
                f.seek(SeekFrom::Start(base))?;
                let copied = std::io::copy(&mut f.take(len), w)?;
                anyhow::ensure!(copied == len, "{} is shorter than its index", data.display());
            }
            w.write_all(&tail)?;
            Ok(len + tail.len() as u64)
        })
    }
}
