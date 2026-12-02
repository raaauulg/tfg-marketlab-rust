//! The cache of the comparison sessions: the tracks they play, kept as recordings in the server's data
//! directory (`cache_dir`) so that a window is not simulated from `t = 0`, nor a tape converted, every time.
//!
//! * A simulated track is `sim-<key>.mlrec`: the frames of the world of a window from `t = 0` up to the end
//!   of the span that asked for it. The key is a digest of everything that decides those frames (the
//!   version of the server, the specification of the world, the bytes of its configuration and sidecar, the
//!   cadences of the engine); any later span that ends at or before the end of the entry reuses it.
//! * A converted span is `real-<window>-<from_q>-<to_q>-<depth>-v<converter>.mlrec`.
//!
//! Entries are written under a temporary name (`.<name>.<pid>-<n>.part`) and renamed when complete, so a
//! reader never sees half an entry. An entry being written is shared: a second session that needs it reads
//! the same track while it grows ([`Cache::acquire`]), and the thread that writes it stops when the last
//! session that uses it is gone. After every new entry the cache drops the least recently used ones
//! until it fits in `cache_max_mib`; an entry that a session is playing is never dropped. Part files left by
//! a process that is gone are removed when the cache is opened.

use crate::track::{Track, TrackWriter};
use anyhow::{Context, Result};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::SystemTime;

/// The cache. See the module documentation.
pub struct Cache {
    dir: PathBuf,
    max_bytes: u64,
    in_use: Mutex<BTreeMap<PathBuf, usize>>,
    counter: AtomicU64,
    live: Mutex<BTreeMap<String, Live>>,
}

impl std::fmt::Debug for Cache {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Cache")
            .field("dir", &self.dir)
            .field("max_bytes", &self.max_bytes)
            .finish()
    }
}

/// An entry being written.
#[derive(Clone)]
struct Live {
    track: Track,
    users: Arc<AtomicUsize>,
    cancel: Arc<AtomicBool>,
}

/// A track a session plays, from the cache or being written. Dropping the last lease of an entry being
/// written stops the thread that writes it.
pub struct Lease {
    /// The track.
    pub track: Track,
    /// Whether it was complete in the cache when the session took it.
    pub cached: bool,
    users: Arc<AtomicUsize>,
    cancel: Arc<AtomicBool>,
    cache: Arc<Cache>,
    _pin: Pin,
}

impl Drop for Lease {
    fn drop(&mut self) {
        let _live = self.cache.live_lock();
        if self.users.fetch_sub(1, Ordering::AcqRel) == 1 {
            self.cancel.store(true, Ordering::Release);
        }
    }
}

/// How a new entry is written: given the writer (whose track the sessions read) and the flag that asks it
/// to stop, it pushes the frames and finishes the writer into the path of the entry.
pub type Producer = Box<dyn FnOnce(TrackWriter, &AtomicBool, &Path) -> Result<()> + Send>;

/// An entry in use: it is not dropped while this lives.
#[derive(Debug)]
pub struct Pin {
    cache: Arc<Cache>,
    path: PathBuf,
}

impl Drop for Pin {
    fn drop(&mut self) {
        let mut m = self.cache.lock();
        if let Some(n) = m.get_mut(&self.path) {
            *n -= 1;
            if *n == 0 {
                m.remove(&self.path);
            }
        }
    }
}

/// Hex sha256 of a sequence of byte strings, each prefixed by its length.
pub fn digest<'a>(parts: impl IntoIterator<Item = &'a [u8]>) -> String {
    let mut h = Sha256::new();
    for p in parts {
        h.update((p.len() as u64).to_le_bytes());
        h.update(p);
    }
    hex::encode(h.finalize())
}

fn pid_alive(pid: u32) -> bool {
    Path::new(&format!("/proc/{pid}")).exists()
}

impl Cache {
    /// The cache in `dir` (created), limited to `max_mib` MiB. Removes the part files of processes that are
    /// gone.
    ///
    /// # Errors
    /// Fails if the directory cannot be created.
    pub fn open(dir: &Path, max_mib: u64) -> Result<Arc<Cache>> {
        std::fs::create_dir_all(dir).with_context(|| format!("creating {}", dir.display()))?;
        if let Ok(rd) = std::fs::read_dir(dir) {
            for e in rd.flatten() {
                let name = e.file_name().to_string_lossy().into_owned();
                if let Some(stem) = name.strip_suffix(".part") {
                    let pid = stem
                        .rsplit_once('.')
                        .and_then(|(_, t)| t.split_once('-'))
                        .and_then(|(p, _)| p.parse::<u32>().ok());
                    if pid.is_none_or(|p| p != std::process::id() && !pid_alive(p)) {
                        let _ = std::fs::remove_file(e.path());
                    }
                }
            }
        }
        Ok(Arc::new(Cache {
            dir: dir.to_path_buf(),
            max_bytes: max_mib.saturating_mul(1 << 20),
            in_use: Mutex::new(BTreeMap::new()),
            counter: AtomicU64::new(0),
            live: Mutex::new(BTreeMap::new()),
        }))
    }

    fn live_lock(&self) -> std::sync::MutexGuard<'_, BTreeMap<String, Live>> {
        self.live.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// The entry `name` for a session that needs its quanta up to `need_q`: the one being written, the
    /// complete one if it reaches `need_q`, or else a new one, written by `produce` on a thread of its own
    /// (with `hello` in its header until the producer sets its own). The new entry replaces the old file
    /// when it is complete, and the cache is trimmed then.
    ///
    /// # Errors
    /// Fails if the part file cannot be created or the thread cannot be started.
    pub fn acquire(self: &Arc<Cache>, name: &str, need_q: u64, hello: Value, produce: Producer) -> Result<Lease> {
        let path = self.path(name);
        let mut live = self.live_lock();
        if let Some(l) = live.get(name) {
            if !l.cancel.load(Ordering::Acquire) && l.track.index().error.is_none() {
                l.users.fetch_add(1, Ordering::AcqRel);
                return Ok(Lease {
                    track: l.track.clone(),
                    cached: false,
                    users: l.users.clone(),
                    cancel: l.cancel.clone(),
                    cache: self.clone(),
                    _pin: self.pin(&path),
                });
            }
        }
        if let Ok(t) = Track::open(&path) {
            if t.end_q() >= need_q {
                return Ok(Lease {
                    track: t,
                    cached: true,
                    users: Arc::new(AtomicUsize::new(1)),
                    cancel: Arc::new(AtomicBool::new(false)),
                    cache: self.clone(),
                    _pin: self.pin(&path),
                });
            }
        }
        let part = self.part(name);
        let (writer, track) = TrackWriter::create(&part, hello, 100)?;
        let entry = Live {
            track: track.clone(),
            users: Arc::new(AtomicUsize::new(1)),
            cancel: Arc::new(AtomicBool::new(false)),
        };
        live.insert(name.to_string(), entry.clone());
        drop(live);
        let (cache, key, cancel, users) = (
            self.clone(),
            name.to_string(),
            entry.cancel.clone(),
            entry.users.clone(),
        );
        let (out, failed) = (path.clone(), track.clone());
        std::thread::Builder::new()
            .name(format!("track-{}", &name[..name.len().min(24)]))
            .spawn(move || {
                let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| produce(writer, &cancel, &out)));
                let mut live = cache.live_lock();
                if live.get(&key).is_some_and(|l| Arc::ptr_eq(&l.users, &users)) {
                    live.remove(&key);
                }
                drop(live);
                match outcome {
                    Ok(Ok(())) => {
                        cache.trim();
                    }
                    Ok(Err(e)) => failed.set_error(&format!("{e:#}")),
                    Err(p) => failed.set_error(&format!(
                        "writing the track panicked: {}",
                        p.downcast_ref::<&str>().copied().unwrap_or("panic")
                    )),
                }
                if failed.index().error.is_some() {
                    let _ = std::fs::remove_file(&part);
                }
            })
            .context("spawning the thread of a track")?;
        Ok(Lease {
            track,
            cached: false,
            users: entry.users,
            cancel: entry.cancel,
            cache: self.clone(),
            _pin: self.pin(&path),
        })
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, BTreeMap<PathBuf, usize>> {
        self.in_use.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// The directory of the cache.
    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// The path of the entry `name` (complete or not).
    pub fn path(&self, name: &str) -> PathBuf {
        self.dir.join(name)
    }

    /// A fresh part file for the entry `name`.
    pub fn part(&self, name: &str) -> PathBuf {
        let n = self.counter.fetch_add(1, Ordering::Relaxed);
        self.dir.join(format!(".{name}.{}-{n}.part", std::process::id()))
    }

    /// Marks the entry `path` as in use (and as just used, for the eviction order) until the pin is dropped.
    pub fn pin(self: &Arc<Cache>, path: &Path) -> Pin {
        *self.lock().entry(path.to_path_buf()).or_insert(0) += 1;
        // the modification time is the last use
        if let Ok(f) = std::fs::File::options().append(true).open(path) {
            let _ = f.set_modified(SystemTime::now());
        }
        Pin {
            cache: self.clone(),
            path: path.to_path_buf(),
        }
    }

    /// Complete entries: `(path, bytes, last use)`, least recently used first.
    pub fn entries(&self) -> Vec<(PathBuf, u64, SystemTime)> {
        let mut out: Vec<(PathBuf, u64, SystemTime)> = std::fs::read_dir(&self.dir)
            .into_iter()
            .flatten()
            .flatten()
            .filter(|e| {
                let n = e.file_name().to_string_lossy().into_owned();
                !n.starts_with('.') && n.ends_with(".mlrec")
            })
            .filter_map(|e| {
                let m = e.metadata().ok()?;
                Some((e.path(), m.len(), m.modified().unwrap_or(SystemTime::UNIX_EPOCH)))
            })
            .collect();
        out.sort_by_key(|e| e.2);
        out
    }

    /// Bytes of the complete entries.
    pub fn bytes(&self) -> u64 {
        self.entries().iter().map(|e| e.1).sum()
    }

    /// Drops the least recently used entries that are not in use until the cache fits in its limit. Returns
    /// the entries dropped.
    pub fn trim(&self) -> Vec<PathBuf> {
        let entries = self.entries();
        let mut total: u64 = entries.iter().map(|e| e.1).sum();
        let in_use = self.lock().clone();
        let mut dropped = Vec::new();
        for (path, len, _) in entries {
            if total <= self.max_bytes {
                break;
            }
            if in_use.contains_key(&path) {
                continue;
            }
            if std::fs::remove_file(&path).is_ok() {
                total -= len;
                dropped.push(path);
            }
        }
        dropped
    }

    /// The figures of `/api/meta` and of the session list: directory, limit and use.
    pub fn to_json(&self) -> serde_json::Value {
        let e = self.entries();
        serde_json::json!({
            "max_mib": self.max_bytes >> 20, "bytes": e.iter().map(|x| x.1).sum::<u64>(), "entries": e.len(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_least_recently_used_entries_go_first_and_pinned_ones_stay() {
        let dir = std::env::temp_dir().join(format!("mldash-cache-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        // a part file of a process that is gone, and one of this process
        std::fs::write(dir.join(".sim-x.mlrec.4000000000-0.part"), b"x").unwrap();
        let mine = format!(".sim-y.mlrec.{}-0.part", std::process::id());
        std::fs::write(dir.join(&mine), b"x").unwrap();
        let c = Cache::open(&dir, 1).unwrap();
        assert!(!dir.join(".sim-x.mlrec.4000000000-0.part").exists());
        assert!(dir.join(&mine).exists());
        let mb = vec![0u8; 400 << 10];
        for (i, n) in ["a.mlrec", "b.mlrec", "c.mlrec"].iter().enumerate() {
            std::fs::write(c.path(n), &mb).unwrap();
            let t = SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_000 + i as u64);
            std::fs::File::options()
                .append(true)
                .open(c.path(n))
                .unwrap()
                .set_modified(t)
                .unwrap();
        }
        assert_eq!(c.entries().len(), 3, "part files are not entries");
        let pin = c.pin(&c.path("a.mlrec"));
        // a is pinned (and now the most recent): b, the oldest, goes and the rest fits in 1 MiB
        let dropped = c.trim();
        assert_eq!(dropped, vec![c.path("b.mlrec")]);
        assert!(c.path("a.mlrec").exists() && c.path("c.mlrec").exists());
        // a pinned entry stays even when it is the oldest
        std::fs::File::options()
            .append(true)
            .open(c.path("a.mlrec"))
            .unwrap()
            .set_modified(SystemTime::UNIX_EPOCH)
            .unwrap();
        std::fs::write(c.path("d.mlrec"), &mb).unwrap();
        assert_eq!(c.trim(), vec![c.path("c.mlrec")]);
        drop(pin);
        std::fs::write(c.path("e.mlrec"), &mb).unwrap();
        assert_eq!(c.trim(), vec![c.path("a.mlrec")]);
        assert_ne!(digest([&b"ab"[..], b"c"]), digest([&b"a"[..], b"bc"]));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
