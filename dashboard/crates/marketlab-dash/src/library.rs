//! The library of saved recordings (`library_dir`, protocol §7).
//!
//! * The rows of `GET /api/recordings`: everything the table and the detail of the Sessions screen show,
//!   read from the header of each file and from the events of its last chunk, without decoding its frames (but
//!   the last block of hashes of a recording saved before its horizon, from the last chunks). They are kept in
//!   memory while the file keeps its size and its time of change.
//! * The side file of each recording, `<name>.meta.json`: its description and the outcome of its verification,
//!   which holds while the recording keeps the size and the time of change it had when it was verified.
//! * The verification of one recording at a time, on a thread of its own ([`Library::start_verify`]): the
//!   recording is replayed from its specification and action log (`verify --recording`) and its hashes compared.

use crate::engine::Observe;
use crate::recording::{self, library_name};
use crate::refusal::code;
use crate::rerun;
use crate::settings::Presets;
use crate::wire::{self, Envelope};
use anyhow::{ensure, Context, Result};
use marketlab_live::BuildDeps;
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap};
use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::UNIX_EPOCH;

/// Suffix of the side file of a recording: `<name>.meta.json`.
pub const META_SUFFIX: &str = ".meta.json";
/// Longest description of a recording, in characters.
pub const MAX_DESCRIPTION: usize = 500;
/// Prefix of the files being imported (never listed: a name of the library does not start with a dot).
const IMPORT_PREFIX: &str = ".import-";
/// Chunks read back from the end of a recording to find its last hashes.
const TAIL_CHUNKS: usize = 3;

/// The verification states of a row (protocol §7).
pub mod state {
    /// Never verified, or the file changed since.
    pub const UNVERIFIED: &str = "unverified";
    /// Being verified now (`progress` in [0, 1]).
    pub const RUNNING: &str = "running";
    /// Replayed from its specification and action log, it gives the hashes it carries.
    pub const REPRODUCIBLE: &str = "reproducible";
    /// Reproducible, and a pure run of the reference model (v1.0) at the horizon of one of its reference runs
    /// that ends in the pinned hashes (`reference` names it).
    pub const IDENTICAL_REFERENCE: &str = "identical_reference";
    /// The replay does not give the hashes it carries (`rows` say which).
    pub const MISMATCH: &str = "mismatch";
    /// Nothing to replay: a real tape, a comparison, a recording without hashes or an unreadable file
    /// (`reason`).
    pub const NOT_APPLICABLE: &str = "not_applicable";
    /// The replay could not run here (`message`), for instance because its preset is not available.
    pub const ERROR: &str = "error";
}

/// An error of the library: the HTTP status, the code of protocol §7 and an English message.
#[derive(Clone, Debug, PartialEq)]
pub struct LibError {
    /// HTTP status.
    pub status: u16,
    /// Stable code ([`crate::refusal::code`]).
    pub code: &'static str,
    /// English text.
    pub message: String,
    /// Details for the code, if any.
    pub data: Option<Value>,
}

impl LibError {
    /// An error without details.
    pub fn new(status: u16, code: &'static str, message: impl Into<String>) -> LibError {
        LibError {
            status,
            code,
            message: message.into(),
            data: None,
        }
    }

    /// The same error with details.
    #[must_use]
    pub fn with_data(mut self, data: Value) -> LibError {
        self.data = Some(data);
        self
    }

    /// `{error, code, data?}`, the body of an error of the API.
    pub fn body(&self) -> Value {
        let mut b = json!({"error": self.message, "code": self.code});
        if let Some(d) = &self.data {
            b["data"] = d.clone();
        }
        b
    }

    fn not_found(name: &str) -> LibError {
        LibError::new(404, code::NOT_FOUND, format!("no recording {name}"))
    }

    fn busy(name: &str) -> LibError {
        LibError::new(409, code::BUSY, format!("{name} is being verified")).with_data(json!({"name": name}))
    }

    fn internal(e: impl fmt::Display) -> LibError {
        LibError::new(500, code::BAD_REQUEST, e.to_string())
    }
}

impl fmt::Display for LibError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for LibError {}

/// The name of the library a request gives (with or without `.mlrec`).
///
/// # Errors
/// `bad_name` for anything else.
pub fn name_of(raw: &str) -> Result<String, LibError> {
    library_name(raw).map_err(|e| LibError::new(400, code::BAD_NAME, format!("{e:#}")))
}

/// A description as stored: trimmed, `None` when empty; at most [`MAX_DESCRIPTION`] characters, without control
/// characters other than line breaks and tabs.
///
/// # Errors
/// `bad_request` for a description that is too long or has control characters.
pub fn clean_description(raw: Option<&str>) -> Result<Option<String>, LibError> {
    let Some(text) = raw.map(str::trim).filter(|t| !t.is_empty()) else {
        return Ok(None);
    };
    if text.chars().count() > MAX_DESCRIPTION {
        return Err(LibError::new(
            400,
            code::BAD_REQUEST,
            format!("a description has at most {MAX_DESCRIPTION} characters"),
        ));
    }
    if text.chars().any(|c| c.is_control() && !matches!(c, '\n' | '\t')) {
        return Err(LibError::new(
            400,
            code::BAD_REQUEST,
            "a description has no control characters",
        ));
    }
    Ok(Some(text.to_string()))
}

/// The side file of the recording `name` of `dir`.
pub fn meta_path(dir: &Path, name: &str) -> PathBuf {
    dir.join(format!("{name}{META_SUFFIX}"))
}

/// What the side file of a recording holds.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Meta {
    /// The description, if any.
    pub description: Option<String>,
    /// The outcome of the last verification, with the size (`bytes`) and the time of change (`modified_ns`) the
    /// recording had then.
    pub verification: Option<Value>,
}

/// Reads the side file of a recording (empty when it is missing or not valid).
pub fn read_meta(dir: &Path, name: &str) -> Meta {
    let v: Value = std::fs::read(meta_path(dir, name))
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or(Value::Null);
    Meta {
        description: v["description"].as_str().map(str::to_string),
        verification: v.get("verification").filter(|x| x.is_object()).cloned(),
    }
}

/// Writes the side file of a recording (through a temporary file); removes it when it would be empty.
///
/// # Errors
/// Fails on an I/O error.
pub fn write_meta(dir: &Path, name: &str, meta: &Meta) -> Result<()> {
    let path = meta_path(dir, name);
    if meta.description.is_none() && meta.verification.is_none() {
        match std::fs::remove_file(&path) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e.into()),
            _ => return Ok(()),
        }
    }
    let mut m = Map::new();
    if let Some(d) = &meta.description {
        m.insert("description".into(), Value::from(d.clone()));
    }
    if let Some(v) = &meta.verification {
        m.insert("verification".into(), v.clone());
    }
    let tmp = dir.join(format!(".{name}{META_SUFFIX}.tmp"));
    std::fs::write(&tmp, serde_json::to_vec_pretty(&Value::Object(m))?)
        .with_context(|| format!("writing {}", tmp.display()))?;
    std::fs::rename(&tmp, &path).with_context(|| format!("renaming {} into place", tmp.display()))?;
    Ok(())
}

/// Size and time of change (ns since the epoch) of a file.
pub fn stamp(path: &Path) -> Option<(u64, u64)> {
    let m = std::fs::metadata(path).ok().filter(std::fs::Metadata::is_file)?;
    let t = m
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| u64::try_from(d.as_nanos()).unwrap_or(u64::MAX));
    Some((m.len(), t))
}

/// The name of the recording `path` in the library of `dir`: `Some` when the file lies in that directory (both
/// resolved, links followed) and its file name is a name of the library.
pub fn name_in(dir: &Path, path: &Path) -> Option<String> {
    let name = path.file_name()?.to_str()?;
    let parent = match path.parent() {
        Some(p) if !p.as_os_str().is_empty() => p,
        _ => Path::new("."),
    };
    let same = parent.canonicalize().ok()? == dir.canonicalize().ok()?;
    (same && name_of(name).ok().as_deref() == Some(name)).then(|| name.to_string())
}

/// Writes the outcome of a verification of the recording `name` of the library `dir` to its side file (its
/// description is kept), as the verification of the server does: `out` is the answer of
/// [`rerun::verify_recording_observed`], `stamp` the size and time of change the recording had when it began
/// ([`stamp`]), `wall_s` how long it took. Returns the state written (without the stamp).
///
/// # Errors
/// Fails on an I/O error.
pub fn write_verification(dir: &Path, name: &str, stamp: (u64, u64), out: Result<Value>, wall_s: f64) -> Result<Value> {
    let mut v = outcome(out);
    v["checked_s"] = Value::from(
        std::time::SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_secs()),
    );
    v["wall_s"] = Value::from(wall_s);
    let state = v.clone();
    v["bytes"] = Value::from(stamp.0);
    v["modified_ns"] = Value::from(stamp.1);
    let mut meta = read_meta(dir, name);
    meta.verification = Some(v);
    write_meta(dir, name, &meta)?;
    Ok(state)
}

/// What a recording is: `"real"` (a converted tape), `"compare"` (a comparison session: a simulated world and a
/// real tape) or `"sim"`.
pub fn source_of(header: &Value) -> &'static str {
    let s = &header["hello"]["session"];
    let feeds: Vec<&Value> = s["feeds"].as_array().map(|a| a.iter().collect()).unwrap_or_default();
    let real = |f: &&Value| f["source"] == "real";
    if header["track"]["kind"] == "real"
        || s["spec"]["preset"] == "real"
        || (!feeds.is_empty() && feeds.iter().all(real))
    {
        "real"
    } else if s.get("compare").is_some_and(|c| !c.is_null())
        || s["spec"].get("compare").is_some_and(|c| !c.is_null())
        || feeds.iter().any(real)
    {
        "compare"
    } else {
        "sim"
    }
}

/// An injection of the action log as the library lists it: `{t_ns, kind, held_ns?, inst?, ...}` with the fields
/// of its kind (protocol §7).
pub fn injection_of(record: &Value, lot_size: Option<f64>) -> Value {
    let a = &record["action"];
    let kind = a["kind"].as_str().unwrap_or("");
    let t_ns = record["at_ns"].as_i64().or_else(|| record["boundary_ns"].as_i64());
    let mut m = Map::new();
    m.insert("t_ns".into(), Value::from(t_ns));
    m.insert("kind".into(), Value::from(kind));
    if let Some(h) = record["held_ns"].as_i64() {
        m.insert("held_ns".into(), Value::from(h));
    }
    if let Some(i) = a.get("inst").filter(|i| !i.is_null()) {
        m.insert("inst".into(), i.clone());
    }
    fn copy(m: &mut Map<String, Value>, a: &Value, key: &str, to: &str) {
        if let Some(v) = a.get(key).filter(|v| !v.is_null()) {
            m.insert(to.into(), v.clone());
        }
    }
    match kind {
        "large_order" => {
            copy(&mut m, a, "seat", "seat");
            copy(&mut m, a, "side", "side");
            copy(&mut m, a, "qty", "qty_lots");
            copy(&mut m, a, "limit_price", "limit_price");
            copy(&mut m, a, "post_only", "post_only");
            if let (Some(q), Some(lot)) = (a["qty"].as_f64(), lot_size) {
                // the quantity in units of the base asset, rounded to the lot (no binary residue)
                let base = (q * lot * 1e8).round() / 1e8;
                m.insert("qty_base".into(), Value::from(base));
            }
        }
        "cancel" | "cancel_all" => {
            copy(&mut m, a, "seat", "seat");
            let reached = record["cids"]
                .as_array()
                .or_else(|| record["order_ids"].as_array())
                .map(Vec::len);
            m.insert(
                "orders".into(),
                Value::from(reached.unwrap_or(usize::from(kind == "cancel"))),
            );
        }
        "perp_shock" => {
            copy(&mut m, a, "bp", "bp");
            copy(&mut m, a, "duration_ns", "duration_ns");
            copy(&mut m, a, "ramp_ns", "ramp_ns");
        }
        "liquidity_withdrawal" => {
            m.insert(
                "groups".into(),
                a.get("groups")
                    .filter(|g| g.is_array())
                    .cloned()
                    .unwrap_or_else(|| json!(["mm", "mmq"])),
            );
            copy(&mut m, a, "fraction", "fraction");
            copy(&mut m, a, "duration_ns", "duration_ns");
        }
        _ => {}
    }
    Value::Object(m)
}

/// The hashes of a recording, from the messages of its last chunks (in order): the `verify` event at the horizon
/// (`final: true`), or else the last hash block of feed `0`.
fn hashes_of(chunks: &[Vec<bytes::Bytes>], quantum_ns: i64) -> Value {
    for msgs in chunks.iter().rev() {
        for m in msgs.iter().rev() {
            if let Ok(Envelope::Event) = wire::peek(m) {
                let Ok(v) = wire::decode_value(m) else { continue };
                if v["kind"] == "verify" {
                    let mut h = json!({
                        "log_hash": v["log_hash"], "econ_hash": v["econ_hash"], "events": v["events"],
                        "at_ns": v["horizon_ns"], "final": v["finished"] == true,
                    });
                    if let Some(t) = v.get("twin").filter(|t| t.is_object()) {
                        h["twin"] =
                            json!({"log_hash": t["log_hash"], "econ_hash": t["econ_hash"], "events": t["events"]});
                    }
                    return h;
                }
            }
        }
    }
    for msgs in chunks.iter().rev() {
        for m in msgs.iter().rev() {
            if let Ok(Envelope::Frame { feed: 0, inst: 0, .. }) = wire::peek(m) {
                let Ok(f) = wire::decode_frame(m) else { continue };
                if let Some(h) = f.slow.as_ref().and_then(|s| s.hash.as_ref()) {
                    return json!({
                        "log_hash": h.log, "econ_hash": null, "events": h.events,
                        "at_ns": (f.q0 + u64::from(f.n)) as i64 * quantum_ns, "final": false,
                    });
                }
            }
        }
    }
    Value::Null
}

/// Everything of a row of the library that comes from the file (protocol §7): the header, and the last chunks
/// for the hashes. `presets` gives the value each changed parameter has in the preset (`default`), when known.
///
/// # Errors
/// Fails if the file is not a recording.
pub fn summary(path: &Path, presets: Option<&Presets>) -> Result<Value> {
    let mut f = std::fs::File::open(path).with_context(|| format!("opening {}", path.display()))?;
    let len = f.metadata()?.len();
    let (header, n) = recording::read_header_from(&mut f, path)?;
    ensure!(
        header.get("proto").and_then(Value::as_u64) == Some(u64::from(wire::PROTO)),
        "unsupported protocol version"
    );
    let s = &header["hello"]["session"];
    ensure!(s.is_object(), "the header has no hello with a session");
    let spec = &s["spec"];
    let feed0 = &s["feeds"][0];
    let source = source_of(&header);
    let quantum = s["quantum_ns"].as_i64().unwrap_or(100_000_000);
    let rows = recording::index_rows(&header)?;
    let data_start = recording::PREAMBLE as u64 + n;
    let end_q = header["end_q"].as_u64().or_else(|| {
        header["end_qs"]
            .as_array()
            .and_then(|a| a.last())
            .and_then(Value::as_u64)
    });
    // the last chunks, those that are in the file
    let mut tail = Vec::new();
    let whole: Vec<&(u64, u64, u64)> = rows.iter().filter(|r| data_start + r.1 + r.2 <= len).collect();
    for &&(_, offset, length) in &whole[whole.len().saturating_sub(TAIL_CHUNKS)..] {
        let gz = recording::read_chunk_at(&mut f, data_start, offset, length)?;
        tail.push(recording::decode_chunk(&gz)?);
    }
    let hashes = hashes_of(&tail, quantum);
    let start_q = rows.first().map(|r| r.0);
    let ns = |q: Option<u64>| q.map(|q| q as i64 * quantum);
    let seats = spec["seats"].as_array().cloned().unwrap_or_default();
    let desk = seats.first().map_or(
        Value::Null,
        |s0| json!({"seats": seats.len(), "inbound_ns": s0["inbound_ns"], "outbound_ns": s0["outbound_ns"]}),
    );
    let preset = spec["preset"].as_str();
    let defaults: BTreeMap<String, f64> = match (presets, preset) {
        (Some(ps), Some(id)) => ps.get(id).map(|p| ps.defaults(p)).unwrap_or_default(),
        _ => BTreeMap::new(),
    };
    let params: Vec<Value> = spec["overrides"]
        .as_object()
        .into_iter()
        .flatten()
        .map(|(id, v)| json!({"id": id, "value": v, "default": defaults.get(id)}))
        .collect();
    let lot_size = feed0["lot_size"].as_f64();
    let injections: Vec<Value> = spec["actions"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|r| injection_of(r, lot_size))
        .collect();
    let window = spec["window"].as_str().or_else(|| feed0["window"]["label"].as_str());
    let reference_tape = match (source, window) {
        ("real", _) | (_, None) => Value::Null,
        (_, Some("synthetic")) => Value::from("synthetic"),
        _ => Value::from("real"),
    };
    let model = spec["model"].as_str().unwrap_or(marketlab_live::DEFAULT_MODEL);
    let pick = |v: &Value| if v.is_object() { v.clone() } else { Value::Null };
    let compare = match s.get("compare").filter(|c| c.is_object()) {
        Some(c) => json!({"from_ns": c["from_ns"], "to_ns": c["to_ns"]}),
        None => pick(&spec["compare"]),
    };
    Ok(json!({
        "title": s["name"],
        "header_description": header["description"],
        "source": source,
        "model": model,
        "experimental": s["experimental"] == true,
        "preset": preset,
        "window": window,
        "window_t0_ns": feed0["window"]["t0_abs_ns"],
        "reference_tape": reference_tape,
        "seed": spec["seed"],
        "horizon_ns": s["horizon_ns"],
        "quantum_ns": quantum,
        "warmup_ns": s["warmup_ns"].as_i64().unwrap_or(0),
        "start_ns": ns(start_q),
        "end_ns": ns(end_q),
        "recorded_ns": match (start_q, end_q) { (Some(a), Some(b)) => Value::from((b.saturating_sub(a)) as i64 * quantum), _ => Value::Null },
        "desk": desk,
        "probes": spec["probes"] == true,
        "twin": source == "sim" && s["feeds"].as_array().is_some_and(|f| f.len() > 1),
        "params": params,
        "injections": injections,
        "caveats": s.get("caveats").filter(|c| c.is_array()).cloned().unwrap_or_else(|| json!([])),
        "compare": compare,
        "span": pick(&spec["span"]),
        "hashes": hashes,
        "chunks": rows.len(),
        "end_q": end_q,
        "session": {"name": s["name"], "preset": spec["preset"], "window": spec["window"], "seed": spec["seed"],
                    "horizon_ns": s["horizon_ns"], "quantum_ns": s["quantum_ns"]},
    }))
}

/// The verification that is running.
struct Running {
    name: String,
    /// The share done, as the bits of an `f64`.
    progress: AtomicU64,
    cancel: AtomicBool,
}

/// The size and time of change of a file and its summary (or why it could not be read).
type Stamped = (u64, u64, std::result::Result<Value, String>);

/// The library of a server. See the module documentation.
pub struct Library {
    dir: PathBuf,
    /// Per name: the summary of the file as it was.
    cache: Mutex<HashMap<String, Stamped>>,
    running: Mutex<Option<Arc<Running>>>,
    imports: AtomicU64,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

impl Library {
    /// The library of `dir`. Files left by an import that did not finish are removed.
    pub fn new(dir: &Path) -> Library {
        for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
            if e.file_name().to_string_lossy().starts_with(IMPORT_PREFIX) && e.path().is_file() {
                let _ = std::fs::remove_file(e.path());
            }
        }
        Library {
            dir: dir.to_path_buf(),
            cache: Mutex::new(HashMap::new()),
            running: Mutex::new(None),
            imports: AtomicU64::new(0),
        }
    }

    /// The directory of the library.
    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// The file of a recording (whether or not it exists).
    pub fn path(&self, name: &str) -> PathBuf {
        self.dir.join(name)
    }

    fn summary_cached(&self, name: &str, presets: Option<&Presets>) -> Option<Stamped> {
        let path = self.path(name);
        let (bytes, modified) = stamp(&path)?;
        if let Some((b, m, s)) = lock(&self.cache).get(name) {
            if *b == bytes && *m == modified {
                return Some((bytes, modified, s.clone()));
            }
        }
        let s = summary(&path, presets).map_err(|e| format!("{e:#}"));
        lock(&self.cache).insert(name.to_string(), (bytes, modified, s.clone()));
        Some((bytes, modified, s))
    }

    /// The name and the share done of the verification that is running, if any.
    pub fn running(&self) -> Option<(String, f64)> {
        lock(&self.running)
            .as_ref()
            .map(|r| (r.name.clone(), f64::from_bits(r.progress.load(Ordering::Relaxed))))
    }

    /// Whether the recording `name` is being verified.
    pub fn busy(&self, name: &str) -> bool {
        lock(&self.running).as_ref().is_some_and(|r| r.name == name)
    }

    /// The row of the recording `name` (protocol §7), `None` when there is no such file. `url_prefix` goes
    /// before the name in `url` (`/api/recordings/` for the server, `recordings/` for a static site).
    pub fn row(&self, name: &str, presets: Option<&Presets>, url_prefix: &str) -> Option<Value> {
        let (bytes, modified, sum) = self.summary_cached(name, presets)?;
        let mut row = Map::new();
        row.insert("name".into(), Value::from(name));
        row.insert("url".into(), Value::from(format!("{url_prefix}{name}")));
        row.insert("bytes".into(), Value::from(bytes));
        row.insert("modified_s".into(), Value::from(modified / 1_000_000_000));
        match sum {
            Err(e) => {
                row.insert("error".into(), Value::from(e));
                row.insert(
                    "verification".into(),
                    json!({"state": state::NOT_APPLICABLE, "reason": "unreadable"}),
                );
            }
            Ok(Value::Object(s)) => {
                let meta = read_meta(&self.dir, name);
                let verification = self.verification(name, &s, &meta, (bytes, modified));
                for (k, v) in s {
                    if k == "header_description" {
                        let d = meta.description.clone().map(Value::from).unwrap_or(v);
                        row.insert("description".into(), d);
                    } else {
                        row.insert(k, v);
                    }
                }
                row.insert("verification".into(), verification);
            }
            Ok(_) => {}
        }
        Some(Value::Object(row))
    }

    fn verification(&self, name: &str, s: &Map<String, Value>, meta: &Meta, stamp: (u64, u64)) -> Value {
        let source = s.get("source").and_then(Value::as_str).unwrap_or("sim");
        if source != "sim" {
            return json!({"state": state::NOT_APPLICABLE, "reason": source});
        }
        if let Some((_, p)) = self.running().filter(|(n, _)| n == name) {
            return json!({"state": state::RUNNING, "progress": p});
        }
        if s.get("hashes").is_none_or(Value::is_null) {
            return json!({"state": state::NOT_APPLICABLE, "reason": "no_hashes"});
        }
        match &meta.verification {
            Some(v) if v["bytes"].as_u64() == Some(stamp.0) && v["modified_ns"].as_u64() == Some(stamp.1) => {
                let mut v = v.clone();
                if let Some(m) = v.as_object_mut() {
                    m.remove("bytes");
                    m.remove("modified_ns");
                }
                v
            }
            _ => json!({"state": state::UNVERIFIED}),
        }
    }

    /// Every row of the library, by name.
    pub fn rows(&self, presets: Option<&Presets>, url_prefix: &str) -> Vec<Value> {
        let names: Vec<String> = recording::list_library(&self.dir).into_iter().map(|(n, _)| n).collect();
        lock(&self.cache).retain(|k, _| names.contains(k));
        names.iter().filter_map(|n| self.row(n, presets, url_prefix)).collect()
    }

    /// Starts the side file of a recording just written (saved, converted or imported): its description, no
    /// verification.
    ///
    /// # Errors
    /// Fails on an I/O error.
    pub fn fresh_meta(&self, name: &str, description: Option<String>) -> Result<()> {
        lock(&self.cache).remove(name);
        write_meta(
            &self.dir,
            name,
            &Meta {
                description,
                verification: None,
            },
        )
    }

    /// A new temporary file for an import (removed if the import fails, and when the server starts).
    pub fn import_part(&self) -> PathBuf {
        let n = self.imports.fetch_add(1, Ordering::Relaxed);
        self.dir.join(format!("{IMPORT_PREFIX}{}-{n}", std::process::id()))
    }

    /// Accepts the file `part` (written by the caller in [`Library::import_part`]) as the recording `name`, if it
    /// reads whole ([`recording::check_file`]). The description is the one given or, without one, the header's.
    ///
    /// # Errors
    /// `unreadable` (422), `exists` (409, without `overwrite`), `busy` (409, being verified); `part` is removed
    /// then.
    pub fn import(
        &self,
        part: &Path,
        name: &str,
        overwrite: bool,
        description: Option<String>,
    ) -> Result<(), LibError> {
        let outcome = (|| {
            let check = recording::check_file(part)
                .map_err(|e| LibError::new(422, code::UNREADABLE, format!("not a complete recording: {e:#}")))?;
            if self.busy(name) {
                return Err(LibError::busy(name));
            }
            let dest = self.path(name);
            if dest.exists() && !overwrite {
                return Err(LibError::new(
                    409,
                    code::EXISTS,
                    format!("{name} exists (pass overwrite=true)"),
                ));
            }
            std::fs::rename(part, &dest).map_err(LibError::internal)?;
            let description = match description {
                Some(d) => Some(d),
                None => clean_description(check.header["description"].as_str()).unwrap_or(None),
            };
            self.fresh_meta(name, description).map_err(LibError::internal)
        })();
        if outcome.is_err() {
            let _ = std::fs::remove_file(part);
        }
        outcome
    }

    /// Removes a recording and its side file.
    ///
    /// # Errors
    /// `not_found`, or `busy` while it is being verified.
    pub fn delete(&self, name: &str) -> Result<(), LibError> {
        if self.busy(name) {
            return Err(LibError::busy(name));
        }
        let path = self.path(name);
        if !path.is_file() {
            return Err(LibError::not_found(name));
        }
        std::fs::remove_file(&path).map_err(LibError::internal)?;
        let _ = std::fs::remove_file(meta_path(&self.dir, name));
        lock(&self.cache).remove(name);
        Ok(())
    }

    /// Renames a recording (with its side file and its verification) and/or changes its description (`Some(None)`
    /// clears it). Returns the name it has now.
    ///
    /// # Errors
    /// `not_found`, `bad_name`, `exists` (the new name is taken), `busy` (being verified).
    pub fn update(
        &self,
        name: &str,
        new_name: Option<&str>,
        description: Option<Option<String>>,
    ) -> Result<String, LibError> {
        if !self.path(name).is_file() {
            return Err(LibError::not_found(name));
        }
        if self.busy(name) {
            return Err(LibError::busy(name));
        }
        let target = match new_name {
            Some(raw) => name_of(raw)?,
            None => name.to_string(),
        };
        if target != name {
            if self.path(&target).exists() {
                return Err(LibError::new(409, code::EXISTS, format!("{target} exists")));
            }
            std::fs::rename(self.path(name), self.path(&target)).map_err(LibError::internal)?;
            let meta = meta_path(&self.dir, name);
            if meta.exists() {
                std::fs::rename(&meta, meta_path(&self.dir, &target)).map_err(LibError::internal)?;
            }
            lock(&self.cache).remove(name);
        }
        if let Some(d) = description {
            let mut meta = read_meta(&self.dir, &target);
            meta.description = d;
            write_meta(&self.dir, &target, &meta).map_err(LibError::internal)?;
        }
        Ok(target)
    }

    /// Starts the verification of the recording `name` on a thread of its own (one at a time): it is replayed
    /// from its specification and action log and its hashes compared ([`rerun::verify_recording_observed`]);
    /// the outcome goes to its side file.
    ///
    /// # Errors
    /// `not_found`, `unreadable`, `not_applicable` (a real tape or a comparison, or no hashes to compare with),
    /// `busy` (a verification is running: `data: {name}`).
    pub fn start_verify(self: &Arc<Self>, name: &str, presets: Presets, deps: BuildDeps) -> Result<(), LibError> {
        let Some((bytes, modified, sum)) = self.summary_cached(name, Some(&presets)) else {
            return Err(LibError::not_found(name));
        };
        let sum = sum.map_err(|e| LibError::new(422, code::UNREADABLE, e))?;
        let source = sum["source"].as_str().unwrap_or("sim");
        if source != "sim" {
            return Err(LibError::new(
                400,
                code::NOT_APPLICABLE,
                format!("a recording of source {source} cannot be replayed from a specification"),
            )
            .with_data(json!({"source": source})));
        }
        if sum["hashes"].is_null() {
            return Err(LibError::new(
                400,
                code::NOT_APPLICABLE,
                "the recording carries no hash to compare with",
            )
            .with_data(json!({"source": source, "reason": "no_hashes"})));
        }
        let run = Arc::new(Running {
            name: name.to_string(),
            progress: AtomicU64::new(0f64.to_bits()),
            cancel: AtomicBool::new(false),
        });
        {
            let mut slot = lock(&self.running);
            if let Some(r) = slot.as_ref() {
                return Err(LibError::new(
                    409,
                    code::BUSY,
                    format!("{} is being verified: one verification at a time", r.name),
                )
                .with_data(json!({"name": r.name})));
            }
            *slot = Some(run.clone());
        }
        let lib = self.clone();
        let path = self.path(name);
        let spawned = std::thread::Builder::new()
            .name("verify-recording".into())
            .spawn(move || {
                let began = std::time::Instant::now();
                let progress = |p: f64| run.progress.store(p.clamp(0.0, 1.0).to_bits(), Ordering::Relaxed);
                let observe = Observe {
                    progress: Some(&progress),
                    cancel: Some(&run.cancel),
                };
                let out = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    rerun::verify_recording_observed(&path, &presets, &deps, &observe)
                }))
                .unwrap_or_else(|_| Err(anyhow::anyhow!("the verification panicked")));
                if !run.cancel.load(Ordering::Relaxed) {
                    let wall_s = began.elapsed().as_secs_f64();
                    if let Err(e) = write_verification(&lib.dir, &run.name, (bytes, modified), out, wall_s) {
                        eprintln!("verification of {}: {e:#}", run.name);
                    }
                }
                let mut slot = lock(&lib.running);
                if slot.as_ref().is_some_and(|r| Arc::ptr_eq(r, &run)) {
                    *slot = None;
                }
            });
        if let Err(e) = spawned {
            *lock(&self.running) = None;
            return Err(LibError::internal(e));
        }
        Ok(())
    }

    /// Stops the verification that is running, if any (at shutdown); its outcome is not written.
    pub fn cancel(&self) {
        if let Some(r) = lock(&self.running).as_ref() {
            r.cancel.store(true, Ordering::Relaxed);
        }
    }

    /// Waits until no verification runs or `timeout` passed; returns whether none runs.
    pub fn wait_idle(&self, timeout: std::time::Duration) -> bool {
        let began = std::time::Instant::now();
        while began.elapsed() < timeout {
            if lock(&self.running).is_none() {
                return true;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        false
    }
}

/// The verification state of the answer of [`rerun::verify_recording_observed`].
fn outcome(out: Result<Value>) -> Value {
    match out {
        Ok(o) if o["ok"] == true => match o["reference"]["name"].as_str() {
            Some(r) if o["reference"]["match"] == true => {
                json!({"state": state::IDENTICAL_REFERENCE, "reference": r, "until_ns": o["until_ns"]})
            }
            _ => json!({"state": state::REPRODUCIBLE, "until_ns": o["until_ns"]}),
        },
        Ok(o) => json!({"state": state::MISMATCH, "until_ns": o["until_ns"], "rows": o["rows"]}),
        Err(e) => json!({"state": state::ERROR, "message": format!("{e:#}")}),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn descriptions_are_trimmed_and_bounded() {
        assert_eq!(clean_description(None).unwrap(), None);
        assert_eq!(clean_description(Some("  ")).unwrap(), None);
        assert_eq!(
            clean_description(Some(" compra a mercado\n")).unwrap().as_deref(),
            Some("compra a mercado")
        );
        assert_eq!(
            clean_description(Some(&"x".repeat(MAX_DESCRIPTION + 1)))
                .unwrap_err()
                .code,
            code::BAD_REQUEST
        );
        assert!(clean_description(Some("a\u{7}b")).is_err());
    }

    #[test]
    fn injections_are_structured() {
        let order = json!({"boundary_ns": 130_000_000_000i64, "at_ns": 130_000_000_000i64,
                           "action": {"kind": "large_order", "seat": 0, "side": 1, "qty": 1_000_000}, "cid": "desk-0-1"});
        assert_eq!(
            injection_of(&order, Some(1e-5)),
            json!({"t_ns": 130_000_000_000i64, "kind": "large_order", "seat": 0, "side": 1, "qty_lots": 1_000_000,
                   "qty_base": 10.0})
        );
        let w =
            json!({"boundary_ns": 5, "action": {"kind": "liquidity_withdrawal", "fraction": 0.5, "duration_ns": 10}});
        assert_eq!(
            injection_of(&w, None),
            json!({"t_ns": 5, "kind": "liquidity_withdrawal", "groups": ["mm", "mmq"], "fraction": 0.5, "duration_ns": 10})
        );
        let c =
            json!({"boundary_ns": 7, "held_ns": 3, "action": {"kind": "cancel_all", "seat": 1}, "cids": ["a", "b"]});
        assert_eq!(
            injection_of(&c, None),
            json!({"t_ns": 7, "kind": "cancel_all", "held_ns": 3, "seat": 1, "orders": 2})
        );
    }

    #[test]
    fn sources_are_told_apart() {
        let sim = json!({"hello": {"session": {"spec": {"preset": "sintetico"}, "feeds": [{"source": "sim"}]}}});
        let real = json!({"track": {"kind": "real"}, "hello": {"session": {"feeds": [{"source": "real"}]}}});
        let cmp = json!({"hello": {"session": {"compare": {"from_ns": 1}, "feeds": [{"source": "sim"}, {"source": "real"}]}}});
        assert_eq!(
            (source_of(&sim), source_of(&real), source_of(&cmp)),
            ("sim", "real", "compare")
        );
    }
}
