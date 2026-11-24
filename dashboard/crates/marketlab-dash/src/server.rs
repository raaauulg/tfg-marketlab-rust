//! The HTTP API, the WebSocket of the sessions and the static front end (axum, loopback only).
//!
//! | Route | |
//! |---|---|
//! | `GET /api/meta` | version, limits, presets, parameters |
//! | `POST /api/validate` | a set of parameter overrides checked against the catalogue and the reader |
//! | `GET /api/sessions`, `POST /api/sessions`, `DELETE /api/sessions/{id}` | live sessions (and comparison sessions, `compare: true`) |
//! | `POST /api/real` | a span of a real tape converted into a recording of the library |
//! | `POST /api/sessions/{id}/save` | the recording of a session into the library |
//! | `GET /api/recordings`, `GET /api/recordings/{name}` | the library ([`crate::library`]), downloads with ranges |
//! | `POST /api/recordings` | a recording imported into the library (`application/octet-stream`) |
//! | `PATCH /api/recordings/{name}`, `DELETE /api/recordings/{name}` | rename, describe, remove |
//! | `GET /api/recordings/{name}/info`, `POST /api/recordings/{name}/verify` | one row; its verification |
//! | `GET /ws/sessions/{id}` | binary frames to the client, JSON control messages from it |
//! | `GET /api/sessions/{id}/debug/book` | the book of the kernel now (only with `--debug-api`, for tests) |
//!
//! Anything else is a file of the front end (`--web`), with `index.html` for the routes of the
//! single-page application.
//!
//! Every request, the WebSocket included, must name the server in `Host` as `127.0.0.1:<port>`,
//! `localhost:<port>` or `[::1]:<port>`, and an `Origin`, when there is one, must be the server's own
//! (or one given with `--allow-origin`); anything else gets 403. That keeps a page of another site
//! open in the same browser, or a name rebound to 127.0.0.1, from driving or reading the server. A
//! `POST` or `PATCH` must say `Content-Type: application/json` (415 otherwise), so it cannot be sent by a
//! plain cross-site form either; the one exception, the import of a recording, must say
//! `application/octet-stream`, which a form cannot send either.
//!
//! Offline (`serve --offline`), everything that would simulate or convert is refused with `403` and the code
//! `offline` (protocol §7); the library, its downloads and the front end are served.

use crate::cache::Cache;
use crate::engine::{EngineConfig, SECOND_NS, SERVER};
use crate::hub::{HistPart, HubOptions, Msg};
use crate::library::{self, LibError, Library};
use crate::recording;
use crate::refusal::{code, Refused};
use crate::session::{self, Op, Options, Session, State as SessionState, MAX_SPEED};
use crate::settings::{Presets, SessionRequest, Settings, ValidateRequest};
use crate::wire::{self, Envelope};
use anyhow::{bail, Context, Result};
use axum::body::Body;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{DefaultBodyLimit, Path as UrlPath, Query, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode, Uri};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use bytes::Bytes;
use futures_util::{SinkExt, StreamExt};
use marketlab_live::{BuildDeps, TapeCache};
use serde_derive::Deserialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::net::SocketAddr;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU16, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tokio::io::AsyncWriteExt;
use tokio::sync::broadcast::error::RecvError;
use tokio::sync::mpsc;

/// Options of the server.
#[derive(Clone, Debug)]
pub struct ServeOptions {
    /// Address to listen on (loopback only unless `allow_remote`).
    pub addr: SocketAddr,
    /// Directory of the compiled front end, if any.
    pub web_dir: Option<PathBuf>,
    /// Only recordings: no session can be created.
    pub offline: bool,
    /// Most live sessions at a time.
    pub max_live: usize,
    /// Accept a non-loopback address.
    pub allow_remote: bool,
    /// Also serve the test routes (`GET /api/sessions/{id}/debug/book`).
    pub debug_api: bool,
    /// Origins besides the server's own that may send requests and open WebSockets (a development
    /// server of the front end on another port), as `http://127.0.0.1:8502`.
    pub allow_origins: Vec<String>,
}

/// The state shared by every handler.
pub struct App {
    presets: Presets,
    settings: Settings,
    opts: ServeOptions,
    sessions: Mutex<BTreeMap<String, Arc<Session>>>,
    creating: tokio::sync::Mutex<()>,
    /// Tapes of the sessions (least recently used let go of beyond its capacity).
    tape_cache: Arc<TapeCache>,
    /// Tapes of `POST /api/validate` (a second of each window, with its look-back), apart from those of
    /// the sessions.
    validate_cache: Arc<TapeCache>,
    /// One validation at a time.
    validating: tokio::sync::Mutex<()>,
    /// The thread that validates, while it has work (see [`validate`]).
    validator: Mutex<Option<Validator>>,
    /// Ids of the threads that validate.
    validators: AtomicU64,
    counter: AtomicU64,
    /// The port the server listens on (0 until it is bound): the one `Host` must name.
    port: AtomicU16,
    /// The cache of the comparison sessions, opened by the first one.
    cache: std::sync::OnceLock<Arc<Cache>>,
    /// A conversion of `POST /api/real` is running (one at a time).
    converting: AtomicBool,
    /// The saved recordings: their rows, side files and verification.
    library: Arc<Library>,
}

impl App {
    /// The state of a server.
    pub fn new(settings: Settings, opts: ServeOptions) -> App {
        let port = opts.addr.port();
        let library = Arc::new(Library::new(&settings.library_dir));
        App {
            presets: Presets::detect(&settings),
            settings,
            opts,
            sessions: Mutex::new(BTreeMap::new()),
            creating: tokio::sync::Mutex::new(()),
            tape_cache: Arc::new(TapeCache::new()),
            validate_cache: Arc::new(TapeCache::with_capacity(VALIDATE_CACHE_BYTES)),
            validating: tokio::sync::Mutex::new(()),
            validator: Mutex::new(None),
            validators: AtomicU64::new(0),
            counter: AtomicU64::new(0),
            port: AtomicU16::new(port),
            converting: AtomicBool::new(false),
            cache: std::sync::OnceLock::new(),
            library,
        }
    }

    fn cache(&self) -> Result<Arc<Cache>> {
        if let Some(c) = self.cache.get() {
            return Ok(c.clone());
        }
        let c = Cache::open(&self.settings.cache_dir, self.settings.cache_max_mib)?;
        Ok(self.cache.get_or_init(|| c).clone())
    }

    fn real_tapes(&self) -> crate::realtape::RealTapes {
        crate::realtape::RealTapes::new(&self.settings.real_tapes_dir, self.presets.guard().clone())
    }

    /// Records the port the server was bound to (the address may have asked for port 0).
    pub fn set_port(&self, port: u16) {
        self.port.store(port, Ordering::Relaxed);
    }

    fn sessions(&self) -> std::sync::MutexGuard<'_, BTreeMap<String, Arc<Session>>> {
        self.sessions.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn session(&self, id: &str) -> Option<Arc<Session>> {
        self.sessions().get(id).cloned()
    }

    fn new_id(&self) -> String {
        let secs = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_secs());
        let n = self.counter.fetch_add(1, Ordering::Relaxed);
        format!("s-{secs:x}-{n}")
    }

    /// The library of saved recordings.
    pub fn library(&self) -> &Arc<Library> {
        &self.library
    }

    /// Closes every session (at shutdown) and stops a verification that is running.
    pub fn close_all(&self) {
        self.library.cancel();
        let all: Vec<Arc<Session>> = std::mem::take(&mut *self.sessions()).into_values().collect();
        for s in all {
            s.close();
        }
    }
}

fn err(status: StatusCode, message: impl std::fmt::Display) -> Response {
    (status, Json(json!({"error": message.to_string()}))).into_response()
}

/// An error with a code of the protocol: `{error, code, data?}`.
fn coded(status: StatusCode, code: &str, message: impl std::fmt::Display, data: Option<Value>) -> Response {
    let mut body = json!({"error": message.to_string(), "code": code});
    if let Some(d) = data {
        body["data"] = d;
    }
    (status, Json(body)).into_response()
}

/// What an offline server answers to anything that would simulate or convert.
fn offline() -> Response {
    coded(
        StatusCode::FORBIDDEN,
        code::OFFLINE,
        "the server runs offline: only recordings are available",
        None,
    )
}

fn lib_err(e: &LibError) -> Response {
    (
        StatusCode::from_u16(e.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
        Json(e.body()),
    )
        .into_response()
}

/// Whether `host` (the value of a `Host` header) names this server on a loopback address.
fn loopback_host(host: &str, port: u16) -> bool {
    let host = host.trim().to_ascii_lowercase();
    let name = match host.rsplit_once(':') {
        Some((name, p)) if !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()) => {
            // port 0: not bound yet (a router built by hand in a test), any port goes
            if port != 0 && p != port.to_string() {
                return false;
            }
            name
        }
        // no port: the default one of `http`
        _ if port != 0 && port != 80 => return false,
        _ => host.as_str(),
    };
    matches!(name, "127.0.0.1" | "localhost" | "[::1]")
}

/// The checks of `Host`, `Origin` and `Content-Type` described in the module documentation.
fn refusal(app: &App, method: &Method, path: &str, headers: &HeaderMap) -> Option<Response> {
    let host = headers.get(header::HOST).and_then(|v| v.to_str().ok()).unwrap_or("");
    if !app.opts.allow_remote && !loopback_host(host, app.port.load(Ordering::Relaxed)) {
        return Some(err(
            StatusCode::FORBIDDEN,
            format!("the Host header must name this server on 127.0.0.1, localhost or [::1], not {host:?}"),
        ));
    }
    if let Some(origin) = headers.get(header::ORIGIN) {
        let origin = origin.to_str().unwrap_or("").trim().to_ascii_lowercase();
        let own = format!("http://{}", host.trim().to_ascii_lowercase());
        let allowed = origin == own
            || app
                .opts
                .allow_origins
                .iter()
                .any(|o| o.trim_end_matches('/').eq_ignore_ascii_case(&origin));
        if !allowed {
            return Some(err(
                StatusCode::FORBIDDEN,
                format!("requests from the origin {origin:?} are not accepted (only {own:?})"),
            ));
        }
    }
    if method == Method::POST || method == Method::PATCH {
        let kind = headers
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.split(';').next())
            .map(|v| v.trim().to_ascii_lowercase())
            .unwrap_or_default();
        // the import of a recording sends its bytes; every other request, JSON
        let import = method == Method::POST && path.trim_end_matches('/') == "/api/recordings";
        let want = if import {
            "application/octet-stream"
        } else {
            "application/json"
        };
        if kind != want {
            return Some(err(
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                if import {
                    "an import must send Content-Type: application/octet-stream (the bytes of the recording)"
                } else {
                    "a POST or PATCH must send Content-Type: application/json (an empty object when there is nothing to say)"
                },
            ));
        }
    }
    None
}

async fn check_request(State(app): State<Arc<App>>, request: Request, next: Next) -> Response {
    match refusal(&app, request.method(), request.uri().path(), request.headers()) {
        Some(r) => r,
        None => next.run(request).await,
    }
}

fn session_json(s: &Session) -> Value {
    let info = s.info();
    let stats = s.hub().stats();
    let d = s.desc();
    json!({
        "id": s.id, "name": d.name, "preset": d.preset, "window": d.window,
        "seed": info.spec.get("seed").cloned().unwrap_or_else(|| Value::from(d.spec.seed)),
        "seats": info.spec.get("seats").and_then(Value::as_array).map_or(d.spec.seats.len(), Vec::len),
        "horizon_ns": info.compare.as_ref().and_then(|c| c["to_ns"].as_i64()).unwrap_or(d.spec.duration_ns),
        "warmup_ns": d.warmup_ns, "spec": info.spec, "injections": info.injections, "feeds": info.feeds,
        "compare": info.compare,
        "rebuild": info.rebuild, "last_rebuild": info.last_rebuild,
        "state": info.state, "now_ns": info.now_ns, "speed": info.speed, "achieved_speed": info.achieved_speed,
        "error": info.error, "verify": info.verify, "clients": s.hub().receivers(),
        "recording": {"state": s.hub().rec_state().name(), "bytes": stats.recorded_bytes, "chunks": stats.chunks},
        "published": {"messages": stats.messages, "bytes": stats.bytes, "frames": stats.frames, "end_q": stats.end_q},
        "ws": format!("/ws/sessions/{}", s.id),
    })
}

/// The body of `GET /api/meta`.
pub fn meta_json(presets: &Presets, settings: &Settings, opts: &ServeOptions) -> Value {
    let params: serde_json::Map<String, Value> = presets
        .list
        .iter()
        .filter(|p| p.missing.is_none())
        .map(|p| (p.id.clone(), crate::params::params_json(p.model, &presets.defaults(p))))
        .collect();
    json!({
        "server": SERVER,
        "proto": wire::PROTO,
        "offline": opts.offline,
        "quantum_ns": EngineConfig::default().quantum_ns,
        "limits": {
            "max_live": opts.max_live, "max_speed": MAX_SPEED, "speeds": [1, 2, 5, 10, 20, 0],
            "max_step": session::MAX_STEP, "max_seats": crate::settings::MAX_SEATS,
            "max_session_mib": settings.max_session_mib, "history_s": settings.history_s,
            "seat": {"latency_ns": crate::params::SEAT_LATENCY_NS},
            "inject": crate::params::inject_limits_json(),
        },
        "presets": presets.to_json(),
        "models": presets.models_json(),
        "compare": {
            "from_s": crate::settings::COMPARE_DEFAULT_S.0, "to_s": crate::settings::COMPARE_DEFAULT_S.1,
            "grid_s": crate::settings::COMPARE_GRID_Q / 10,
            "depth": {"mode": "band", "band_bp": crate::realtape::DEFAULT_BAND_BP},
            "notes": [
                "20260923T06Z and 20260925T12Z are not among the presets: their research configurations do not start with the perpetual of the official runs (the hour before the window is missing); the validation configuration and its replay directory do",
                "the simulated world runs from t = 0 at full speed up to from_s before the span is shown; tracks are cached",
            ],
        },
        "params": params,
        "web": opts.web_dir.is_some(),
    })
}

async fn meta(State(app): State<Arc<App>>) -> Response {
    Json(meta_json(&app.presets, &app.settings, &app.opts)).into_response()
}

/// Capacity of the tape cache of `POST /api/validate`.
const VALIDATE_CACHE_BYTES: usize = 32 << 20;
/// Longest span `POST /api/real` converts with the whole book (`depth: "full"`), in seconds.
pub const MAX_FULL_DEPTH_S: u64 = 1800;

/// The turn of the conversion of `POST /api/real` that is running; the next one may start when it is dropped.
struct Converting(Arc<App>);

impl Drop for Converting {
    fn drop(&mut self) {
        self.0.converting.store(false, Ordering::Release);
    }
}
/// Wall time after which the thread that validates ends if no other validation came.
const VALIDATOR_IDLE: std::time::Duration = std::time::Duration::from_secs(30);

/// A validation for the thread that validates: the request, its dependencies, where the answer goes.
type ValidateJob = (ValidateRequest, BuildDeps, tokio::sync::oneshot::Sender<Value>);

/// The thread that validates the overrides of one preset.
struct Validator {
    id: u64,
    preset: Option<String>,
    jobs: std::sync::mpsc::Sender<ValidateJob>,
    thread: std::thread::JoinHandle<()>,
}

/// `POST /api/validate`, one at a time, on a thread of its own for one preset, which ends after
/// [`VALIDATOR_IDLE`] without work or when a validation for another preset comes. The readers of the
/// simulator keep the input documents they parsed for the life of the thread that parsed them (a few
/// hundred MiB per window): on the threads of the runtime's pool every validation would leave a copy on
/// whichever thread it ran on. Here there is one, of one preset, kept while its controls are being edited
/// (a validation then takes some tens of ms instead of half a second) and freed when the thread ends.
/// Its tapes go to a cache of their own, so that it does not let go of those of the sessions.
async fn validate(State(app): State<Arc<App>>, body: Option<Json<ValidateRequest>>) -> Response {
    if app.opts.offline {
        return offline();
    }
    let req = body.map(|Json(r)| r).unwrap_or_default();
    let _one = app.validating.lock().await;
    let preset = req.preset.clone();
    let deps = BuildDeps {
        tape_cache: Some(app.validate_cache.clone()),
        ..BuildDeps::default()
    };
    // the thread of another preset ends first, so that the documents of one preset only are held
    let other = {
        let mut slot = app.validator.lock().unwrap_or_else(|p| p.into_inner());
        if slot.as_ref().is_some_and(|v| v.preset != preset) {
            slot.take()
        } else {
            None
        }
    };
    if let Some(v) = other {
        drop(v.jobs);
        let _ = tokio::task::spawn_blocking(move || v.thread.join()).await;
    }
    let (tx, rx) = tokio::sync::oneshot::channel();
    let mut job = Some((req, deps, tx));
    {
        let mut slot = app.validator.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(v) = slot.as_ref() {
            if let Err(std::sync::mpsc::SendError(back)) = v.jobs.send(job.take().expect("not sent yet")) {
                job = Some(back);
            }
        }
        if let Some(j) = job {
            let (jobs, wrx) = std::sync::mpsc::channel::<ValidateJob>();
            let id = app.validators.fetch_add(1, Ordering::Relaxed);
            let app2 = app.clone();
            let spawned = std::thread::Builder::new()
                .name("validate".into())
                .spawn(move || validator_main(&app2, id, &wrx));
            let thread = match spawned {
                Ok(t) => t,
                Err(e) => {
                    *slot = None;
                    return err(StatusCode::INTERNAL_SERVER_ERROR, e);
                }
            };
            let _ = jobs.send(j);
            *slot = Some(Validator {
                id,
                preset,
                jobs,
                thread,
            });
        }
    }
    match rx.await {
        Ok(v) => Json(v).into_response(),
        Err(e) => err(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

/// The thread that validates: answers the validations it gets and ends when its channel closes or after
/// [`VALIDATOR_IDLE`] without any (under the lock senders take, so that none is lost).
fn validator_main(app: &App, id: u64, jobs: &std::sync::mpsc::Receiver<ValidateJob>) {
    loop {
        let job = match jobs.recv_timeout(VALIDATOR_IDLE) {
            Ok(j) => j,
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => return,
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                let mut slot = app.validator.lock().unwrap_or_else(|p| p.into_inner());
                match jobs.try_recv() {
                    Ok(j) => j,
                    Err(_) => {
                        if slot.as_ref().is_some_and(|v| v.id == id) {
                            *slot = None;
                        }
                        return;
                    }
                }
            }
        };
        let (req, deps, tx) = job;
        let out = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| app.presets.validate(&req, &deps)))
            .unwrap_or_else(
                |_| json!({"ok": false, "errors": [{"message": "the validation panicked"}], "outside": []}),
            );
        let _ = tx.send(out);
    }
}

async fn list_sessions(State(app): State<Arc<App>>) -> Response {
    let all: Vec<Arc<Session>> = app.sessions().values().cloned().collect();
    Json(Value::Array(all.iter().map(|s| session_json(s)).collect())).into_response()
}

async fn create_session(State(app): State<Arc<App>>, body: Option<Json<SessionRequest>>) -> Response {
    if app.opts.offline {
        return offline();
    }
    let req = body.map(|Json(r)| r).unwrap_or_default();
    let _creating = app.creating.lock().await;
    let live = app
        .sessions()
        .values()
        .filter(|s| !matches!(s.info().state, SessionState::Finished | SessionState::Failed))
        .count();
    if live >= app.opts.max_live {
        return coded(
            StatusCode::CONFLICT,
            code::MAX_LIVE,
            format!(
                "{live} live session(s) already: the limit is {} (close one first)",
                app.opts.max_live
            ),
            Some(json!({"max_live": app.opts.max_live, "live": live})),
        );
    }
    let id = app.new_id();
    if let Some(rec) = req.from_recording.clone() {
        if req.compare.is_some() {
            return err(
                StatusCode::BAD_REQUEST,
                "a session from a recording takes from_recording, with_actions, name, speed, paused and warmup_s only",
            );
        }
        let (app2, req2, id2) = (app.clone(), req.clone(), id.clone());
        let built = tokio::task::spawn_blocking(move || from_recording(&app2, &req2, &rec, &id2)).await;
        return match built {
            Ok(Ok((desc, actions))) => start_session(&app, &req, desc, actions, &id).await,
            Ok(Err(e)) => lib_err(&e),
            Err(e) => err(StatusCode::INTERNAL_SERVER_ERROR, e),
        };
    }
    if req.with_actions.is_some() {
        return err(StatusCode::BAD_REQUEST, "with_actions needs from_recording");
    }
    if req.compare == Some(true) {
        return create_compare(app.clone(), req, id).await;
    }
    if req.from_s.is_some() || req.to_s.is_some() {
        return err(StatusCode::BAD_REQUEST, "from_s and to_s need \"compare\": true");
    }
    let desc = match app.presets.resolve(&req, &id) {
        Ok(d) => d,
        Err(e) => {
            let r = Refused::of(&e);
            let mut body = json!({"error": r.reason, "code": r.code});
            if let Some(d) = r.data {
                body["data"] = d;
            }
            return (StatusCode::BAD_REQUEST, Json(body)).into_response();
        }
    };
    let actions = req.actions.clone().unwrap_or_default();
    start_session(&app, &req, desc, actions, &id).await
}

/// The description and the action log of a session made from a simulated recording of the library
/// (`from_recording`, protocol §7): its specification as `verify --recording` rebuilds it, its warm-up (or the
/// request's `warmup_s`), its name (or the request's), and its action log with `with_actions`.
fn from_recording(
    app: &App,
    req: &SessionRequest,
    raw: &str,
    id: &str,
) -> std::result::Result<(crate::engine::SessionDesc, Vec<Value>), LibError> {
    let other = req.preset.is_some()
        || req.seed.is_some()
        || req.duration_s.is_some()
        || req.seats.is_some()
        || req.overrides.is_some()
        || req.probes.is_some()
        || req.actions.is_some()
        || req.from_s.is_some()
        || req.to_s.is_some();
    if other {
        return Err(LibError::new(
            400,
            code::BAD_REQUEST,
            "a session from a recording takes from_recording, with_actions, name, speed, paused and warmup_s only",
        ));
    }
    let name = library::name_of(raw)?;
    let path = app.library.path(&name);
    if !path.is_file() {
        return Err(LibError::new(404, code::NOT_FOUND, format!("no recording {name}")));
    }
    let header = recording::read_header(&path).map_err(|e| LibError::new(422, code::UNREADABLE, format!("{e:#}")))?;
    let source = library::source_of(&header);
    if source != "sim" {
        return Err(LibError::new(
            400,
            code::NOT_APPLICABLE,
            format!("a recording of source {source} has no specification to open as a live session"),
        )
        .with_data(json!({"source": source})));
    }
    let s = &header["hello"]["session"];
    let Some(horizon) = s["horizon_ns"].as_i64() else {
        return Err(LibError::new(422, code::UNREADABLE, "the recording has no horizon"));
    };
    let mut desc = crate::rerun::desc_of(&app.presets, &s["spec"], horizon, id).map_err(|e| {
        let r = Refused::of(&e);
        LibError {
            status: 400,
            code: r.code,
            message: r.reason,
            data: r.data,
        }
    })?;
    let warmup_ns = match req.warmup_s {
        Some(w) if w.is_finite() && w >= 0.0 => (w * SECOND_NS as f64).round() as i64,
        Some(_) => return Err(LibError::new(400, code::BAD_REQUEST, "warmup_s must not be negative")),
        None => s["warmup_ns"].as_i64().unwrap_or(0),
    };
    desc.warmup_ns = warmup_ns.clamp(0, horizon);
    let title = req
        .name
        .clone()
        .filter(|n| !n.trim().is_empty())
        .or_else(|| s["name"].as_str().map(str::to_string));
    if let Some(t) = title {
        if t.chars().count() > 120 {
            return Err(LibError::new(
                400,
                code::BAD_REQUEST,
                "the name has at most 120 characters",
            ));
        }
        desc.name = t;
    }
    let actions = if req.with_actions == Some(true) {
        s["spec"]["actions"].as_array().cloned().unwrap_or_default()
    } else {
        Vec::new()
    };
    Ok((desc, actions))
}

/// Starts a live session (`POST /api/sessions`) from its description and an action log to replay first.
async fn start_session(
    app: &Arc<App>,
    req: &SessionRequest,
    desc: crate::engine::SessionDesc,
    actions: Vec<Value>,
    id: &str,
) -> Response {
    let speed = req.speed.unwrap_or(1.0);
    if !(speed.is_finite() && (speed == 0.0 || (speed > 0.0 && speed <= MAX_SPEED))) {
        return err(
            StatusCode::BAD_REQUEST,
            format!("speed must be 0 or in (0, {MAX_SPEED}]"),
        );
    }
    let opts = Options {
        engine: EngineConfig::default(),
        hub: HubOptions {
            capacity: app.settings.client_queue.max(16),
            chunk_quanta: 100,
            max_bytes: app.settings.max_session_mib.saturating_mul(1 << 20),
        },
        speed,
        start_paused: req.paused.unwrap_or(false),
        dir: app.settings.state_dir.join(id),
        fault_at_q: None,
        keep_pace_stats: false,
    };
    let deps = BuildDeps {
        tape_cache: Some(app.tape_cache.clone()),
        ..BuildDeps::default()
    };
    let started = tokio::task::spawn_blocking(move || Session::start_with(desc, actions, deps, opts)).await;
    match started {
        Ok(Ok(s)) => {
            app.sessions().insert(s.id.clone(), s.clone());
            (StatusCode::CREATED, Json(session_json(&s))).into_response()
        }
        Ok(Err(e)) => err(StatusCode::UNPROCESSABLE_ENTITY, format!("{e:#}")),
        Err(e) => err(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

fn bad_request(e: &anyhow::Error) -> Response {
    let r = Refused::of(e);
    let mut body = json!({"error": r.reason, "code": r.code});
    if let Some(d) = r.data {
        body["data"] = d;
    }
    (StatusCode::BAD_REQUEST, Json(body)).into_response()
}

/// `POST /api/sessions` with `compare: true` (protocol §6): the guard checks the window and its tape
/// before the session starts.
async fn create_compare(app: Arc<App>, req: SessionRequest, id: String) -> Response {
    let (desc, span) = match app.presets.resolve_compare(&req, &id) {
        Ok(x) => x,
        Err(e) => return bad_request(&e),
    };
    let speed = req.speed.unwrap_or(1.0);
    if !(speed.is_finite() && (speed == 0.0 || (speed > 0.0 && speed <= MAX_SPEED))) {
        return err(
            StatusCode::BAD_REQUEST,
            format!("speed must be 0 or in (0, {MAX_SPEED}]"),
        );
    }
    let opts = crate::compare::CompareOptions {
        engine: EngineConfig::default(),
        hub: HubOptions {
            capacity: app.settings.client_queue.max(16),
            chunk_quanta: 100,
            max_bytes: app.settings.max_session_mib.saturating_mul(1 << 20),
        },
        speed,
        start_paused: req.paused.unwrap_or(false),
        dir: app.settings.state_dir.join(&id),
        depth: crate::realtape::Depth::Band {
            bp: crate::realtape::DEFAULT_BAND_BP,
        },
    };
    let deps = BuildDeps {
        tape_cache: Some(app.tape_cache.clone()),
        ..BuildDeps::default()
    };
    let app2 = app.clone();
    let started = tokio::task::spawn_blocking(move || -> Result<Arc<Session>> {
        let tape = app2.real_tapes().open(&desc.window)?;
        let cache = app2.cache()?;
        crate::compare::start(desc, span, &tape, &cache, &deps, opts)
    })
    .await;
    match started {
        Ok(Ok(s)) => {
            app.sessions().insert(s.id.clone(), s.clone());
            (StatusCode::CREATED, Json(session_json(&s))).into_response()
        }
        Ok(Err(e)) => err(StatusCode::UNPROCESSABLE_ENTITY, format!("{e:#}")),
        Err(e) => err(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

/// A request of `POST /api/real`.
#[derive(Deserialize, Default)]
#[serde(default, deny_unknown_fields)]
struct RealRequest {
    window: Option<String>,
    from_s: Option<f64>,
    to_s: Option<f64>,
    depth: Option<String>,
    name: Option<String>,
    overwrite: bool,
}

/// `POST /api/real`: converts a span of a real tape into a recording of the library (`convert-real`).
async fn convert_real(State(app): State<Arc<App>>, body: Option<Json<RealRequest>>) -> Response {
    if app.opts.offline {
        return offline();
    }
    let req = body.map(|Json(r)| r).unwrap_or_default();
    let Some(window) = req.window.clone() else {
        return err(
            StatusCode::BAD_REQUEST,
            "`window` is required (a token such as 20260921T12Z)",
        );
    };
    let depth = match crate::cli::parse_depth(req.depth.as_deref().unwrap_or("band:25")) {
        Ok(d) => d,
        Err(e) => return err(StatusCode::BAD_REQUEST, format!("{e:#}")),
    };
    // one conversion at a time: a second one is told to wait rather than queued behind it
    if app.converting.swap(true, Ordering::AcqRel) {
        return err(
            StatusCode::CONFLICT,
            "another conversion is running; try again when it ends",
        );
    }
    let turn = Converting(app.clone());
    let app2 = app.clone();
    let out = tokio::task::spawn_blocking(move || -> Result<(StatusCode, Value)> {
        // the turn ends with the conversion, also when the client has gone
        let _turn = turn;
        let refused = |e: &anyhow::Error| {
            let r = Refused::of(e);
            let mut body = json!({"error": r.reason, "code": r.code});
            if let Some(d) = r.data {
                body["data"] = d;
            }
            Ok((StatusCode::BAD_REQUEST, body))
        };
        let tape = match app2.real_tapes().open(&window) {
            Ok(t) => t,
            Err(e) => return refused(&e),
        };
        let window_s = tape.meta.n_steps as f64 / 10.0;
        let mut opts =
            match crate::realtape::ConvertOptions::span(req.from_s.unwrap_or(0.0), req.to_s.unwrap_or(window_s)) {
                Ok(o) => o,
                Err(e) => return refused(&e),
            };
        if depth == crate::realtape::Depth::Full && opts.to_q - opts.from_q > MAX_FULL_DEPTH_S * 10 {
            return refused(&anyhow::Error::new(Refused::out_of_range(
                "to_s",
                Value::Null,
                json!(opts.from_q as f64 / 10.0 + MAX_FULL_DEPTH_S as f64),
                format!(
                    "a span with the whole book (depth \"full\") lasts at most {MAX_FULL_DEPTH_S} s: the whole book of \
                     a window takes about 35 MB per 15 minutes"
                ),
            )));
        }
        opts.depth = depth;
        let raw = req
            .name
            .clone()
            .unwrap_or_else(|| format!("real-{}-{}-{}s", tape.token, opts.from_q / 10, opts.to_q / 10));
        let name = match recording::library_name(&raw) {
            Ok(n) => n,
            Err(e) => return Ok((StatusCode::BAD_REQUEST, json!({"error": format!("{e:#}")}))),
        };
        let dir = app2.settings.library_dir.clone();
        std::fs::create_dir_all(&dir).with_context(|| format!("creating {}", dir.display()))?;
        let path = dir.join(&name);
        if path.exists() && !req.overwrite {
            return Ok((
                StatusCode::CONFLICT,
                json!({"error": format!("{name} exists (pass \"overwrite\": true)"), "code": code::EXISTS}),
            ));
        }
        if app2.library.busy(&name) {
            return Ok((
                StatusCode::CONFLICT,
                json!({"error": format!("{name} is being verified"), "code": code::BUSY}),
            ));
        }
        let part = dir.join(format!(".{name}.part"));
        let began = std::time::Instant::now();
        let (_, stats, bytes) = crate::realtape::convert_to_file(&tape, &opts, &path, &part)?;
        app2.library.fresh_meta(&name, None)?;
        Ok((
            StatusCode::CREATED,
            json!({
                "name": name, "bytes": bytes, "url": format!("/api/recordings/{name}"),
                "window": tape.token, "from_s": opts.from_q as f64 / 10.0, "to_s": opts.to_q as f64 / 10.0,
                "quanta": stats.quanta, "trades": stats.trades, "prints": stats.prints,
                "rows_sent": stats.rows_sent, "wall_s": began.elapsed().as_secs_f64(),
            }),
        ))
    })
    .await;
    match out {
        Ok(Ok((status, body))) => (status, Json(body)).into_response(),
        Ok(Err(e)) => err(StatusCode::UNPROCESSABLE_ENTITY, format!("{e:#}")),
        Err(e) => err(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

async fn delete_session(State(app): State<Arc<App>>, UrlPath(id): UrlPath<String>) -> Response {
    let Some(s) = app.sessions().remove(&id) else {
        return err(StatusCode::NOT_FOUND, format!("no session {id}"));
    };
    let _ = tokio::task::spawn_blocking(move || s.close()).await;
    StatusCode::NO_CONTENT.into_response()
}

/// The book of the kernel at the current boundary of a session (test route, `--debug-api`): every level,
/// in the units of the wire, to compare with the book a client rebuilt from the frames.
async fn debug_book(State(app): State<Arc<App>>, UrlPath(id): UrlPath<String>) -> Response {
    let Some(s) = app.session(&id) else {
        return err(StatusCode::NOT_FOUND, format!("no session {id}"));
    };
    match s.send(Op::Book).await {
        Ok(Ok(v)) => Json(v).into_response(),
        Ok(Err(e)) => err(StatusCode::CONFLICT, e.reason),
        Err(_) => err(StatusCode::CONFLICT, "the session ended"),
    }
}

#[derive(Deserialize, Default)]
#[serde(default, deny_unknown_fields)]
struct SaveRequest {
    name: Option<String>,
    overwrite: bool,
    /// The description of the recording in the library (protocol §7).
    description: Option<String>,
}

async fn save_session(
    State(app): State<Arc<App>>,
    UrlPath(id): UrlPath<String>,
    body: Option<Json<SaveRequest>>,
) -> Response {
    if app.opts.offline {
        return offline();
    }
    let Some(s) = app.session(&id) else {
        return err(StatusCode::NOT_FOUND, format!("no session {id}"));
    };
    let req = body.map(|Json(r)| r).unwrap_or_default();
    let description = match library::clean_description(req.description.as_deref()) {
        Ok(d) => d,
        Err(e) => return lib_err(&e),
    };
    let d = s.desc();
    let raw = req
        .name
        .unwrap_or_else(|| format!("{}-seed{}-{}", d.preset, d.spec.seed, s.id));
    let name = match recording::library_name(&raw) {
        Ok(n) => n,
        Err(e) => return err(StatusCode::BAD_REQUEST, format!("{e:#}")),
    };
    let dir = app.settings.library_dir.clone();
    if let Err(e) = std::fs::create_dir_all(&dir) {
        return err(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("creating {}: {e}", dir.display()),
        );
    }
    let path = dir.join(&name);
    if path.exists() && !req.overwrite {
        return coded(
            StatusCode::CONFLICT,
            code::EXISTS,
            format!("{name} exists (pass \"overwrite\": true)"),
            None,
        );
    }
    if app.library.busy(&name) {
        return lib_err(&LibError::new(409, code::BUSY, format!("{name} is being verified")));
    }
    let app2 = app.clone();
    let name2 = name.clone();
    let out = tokio::task::spawn_blocking(move || {
        // the description also travels in the header, so that a download or an export keeps it
        let mut extra = serde_json::Map::new();
        if let Some(d) = &description {
            extra.insert("description".into(), Value::from(d.clone()));
        }
        let v = s.save_blocking_with(&path, extra)?;
        app2.library.fresh_meta(&name2, description)?;
        // the row of the library (protocol §7.1), which carries the fields of the answer before draft 8
        let before = json!({"name": &name2, "bytes": v["bytes"], "url": format!("{RECORDINGS_URL}{name2}")});
        let row = app2.library.row(&name2, Some(&app2.presets), RECORDINGS_URL);
        anyhow::Ok(row.unwrap_or(before))
    })
    .await;
    match out {
        Ok(Ok(row)) => Json(row).into_response(),
        Ok(Err(e)) => err(StatusCode::INTERNAL_SERVER_ERROR, format!("{e:#}")),
        Err(e) => err(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

async fn list_recordings(State(app): State<Arc<App>>) -> Response {
    let app2 = app.clone();
    let rows = tokio::task::spawn_blocking(move || app2.library.rows(Some(&app2.presets), RECORDINGS_URL))
        .await
        .unwrap_or_default();
    Json(Value::Array(rows)).into_response()
}

/// Where the API serves the recordings of the library.
const RECORDINGS_URL: &str = "/api/recordings/";

/// The name of the library a route names, exactly (`404`-free: a name that is not one is a `bad_name`).
fn route_name(raw: &str) -> std::result::Result<String, LibError> {
    match library::name_of(raw) {
        Ok(n) if n == raw => Ok(n),
        Ok(_) => Err(LibError::new(
            400,
            code::BAD_NAME,
            "not a recording name (it ends in .mlrec)",
        )),
        Err(e) => Err(e),
    }
}

/// `GET /api/recordings/{name}/info`: the row of one recording.
async fn recording_info(State(app): State<Arc<App>>, UrlPath(name): UrlPath<String>) -> Response {
    let name = match route_name(&name) {
        Ok(n) => n,
        Err(e) => return lib_err(&e),
    };
    let app2 = app.clone();
    let row = tokio::task::spawn_blocking(move || app2.library.row(&name, Some(&app2.presets), RECORDINGS_URL)).await;
    match row {
        Ok(Some(r)) => Json(r).into_response(),
        Ok(None) => coded(StatusCode::NOT_FOUND, code::NOT_FOUND, "no such recording", None),
        Err(e) => err(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

/// The query of `POST /api/recordings`.
#[derive(Deserialize, Default)]
#[serde(default, deny_unknown_fields)]
struct ImportQuery {
    name: Option<String>,
    overwrite: Option<bool>,
    description: Option<String>,
}

/// `POST /api/recordings`: imports the recording sent as the body into the library (protocol §7). The bytes
/// go to a temporary file of the library, at most `max_import_mib`; the file is accepted only if it reads whole
/// ([`recording::check_file`]), and only then takes its name.
async fn import_recording(State(app): State<Arc<App>>, Query(q): Query<ImportQuery>, request: Request) -> Response {
    let Some(raw) = q.name.as_deref() else {
        return coded(
            StatusCode::BAD_REQUEST,
            code::BAD_NAME,
            "`name` is required (?name=<file>.mlrec)",
            None,
        );
    };
    let name = match library::name_of(raw) {
        Ok(n) => n,
        Err(e) => return lib_err(&e),
    };
    let description = match library::clean_description(q.description.as_deref()) {
        Ok(d) => d,
        Err(e) => return lib_err(&e),
    };
    let overwrite = q.overwrite.unwrap_or(false);
    let lib = app.library.clone();
    let max = app.settings.max_import_mib.saturating_mul(1 << 20);
    let too_large = || {
        coded(
            StatusCode::PAYLOAD_TOO_LARGE,
            code::TOO_LARGE,
            format!("a recording to import has at most {} MiB", app.settings.max_import_mib),
            Some(json!({"max_bytes": max})),
        )
    };
    let declared = request
        .headers()
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<u64>().ok());
    if declared.is_some_and(|n| n > max) {
        return too_large();
    }
    // what can be told before the upload is told before it
    if lib.busy(&name) {
        return lib_err(&LibError::new(409, code::BUSY, format!("{name} is being verified")));
    }
    if lib.path(&name).exists() && !overwrite {
        return coded(
            StatusCode::CONFLICT,
            code::EXISTS,
            format!("{name} exists (pass overwrite=true)"),
            None,
        );
    }
    if let Err(e) = tokio::fs::create_dir_all(lib.dir()).await {
        return err(StatusCode::INTERNAL_SERVER_ERROR, format!("creating the library: {e}"));
    }
    let part = lib.import_part();
    let written = async {
        let mut file = tokio::fs::File::create(&part).await?;
        let mut stream = request.into_body().into_data_stream();
        let mut n = 0u64;
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.map_err(std::io::Error::other)?;
            n += chunk.len() as u64;
            if n > max {
                return Ok(None);
            }
            file.write_all(&chunk).await?;
        }
        file.sync_all().await?;
        std::io::Result::Ok(Some(n))
    }
    .await;
    match written {
        Ok(Some(_)) => {}
        Ok(None) => {
            let _ = tokio::fs::remove_file(&part).await;
            return too_large();
        }
        Err(e) => {
            let _ = tokio::fs::remove_file(&part).await;
            return coded(
                StatusCode::BAD_REQUEST,
                code::BAD_REQUEST,
                format!("reading the upload: {e}"),
                None,
            );
        }
    }
    let app2 = app.clone();
    let out = tokio::task::spawn_blocking(move || {
        lib.import(&part, &name, overwrite, description)?;
        Ok::<_, LibError>(lib.row(&name, Some(&app2.presets), RECORDINGS_URL))
    })
    .await;
    match out {
        Ok(Ok(Some(row))) => (StatusCode::CREATED, Json(row)).into_response(),
        Ok(Ok(None)) => err(StatusCode::INTERNAL_SERVER_ERROR, "the imported recording vanished"),
        Ok(Err(e)) => lib_err(&e),
        Err(e) => err(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

/// `DELETE /api/recordings/{name}`.
async fn delete_recording(State(app): State<Arc<App>>, UrlPath(name): UrlPath<String>) -> Response {
    let name = match route_name(&name) {
        Ok(n) => n,
        Err(e) => return lib_err(&e),
    };
    let lib = app.library.clone();
    match tokio::task::spawn_blocking(move || lib.delete(&name)).await {
        Ok(Ok(())) => StatusCode::NO_CONTENT.into_response(),
        Ok(Err(e)) => lib_err(&e),
        Err(e) => err(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

/// `PATCH /api/recordings/{name}` with `{name?, description?}`: renames the recording and/or changes its
/// description (`null` or `""` clears it). Answers the row, under the name it has now.
async fn patch_recording(
    State(app): State<Arc<App>>,
    UrlPath(name): UrlPath<String>,
    body: Option<Json<Value>>,
) -> Response {
    let name = match route_name(&name) {
        Ok(n) => n,
        Err(e) => return lib_err(&e),
    };
    let body = body.map(|Json(v)| v).unwrap_or_else(|| json!({}));
    let Some(fields) = body.as_object() else {
        return coded(
            StatusCode::BAD_REQUEST,
            code::BAD_REQUEST,
            "expected {name?, description?}",
            None,
        );
    };
    if let Some(k) = fields.keys().find(|k| !matches!(k.as_str(), "name" | "description")) {
        return coded(
            StatusCode::BAD_REQUEST,
            code::BAD_REQUEST,
            format!("unknown field {k:?}: a recording takes name and description"),
            None,
        );
    }
    let new_name = match fields.get("name") {
        None | Some(Value::Null) => None,
        Some(Value::String(n)) => Some(n.clone()),
        Some(_) => return coded(StatusCode::BAD_REQUEST, code::BAD_NAME, "`name` is a string", None),
    };
    let description = match fields.get("description") {
        None => None,
        Some(Value::Null) => Some(None),
        Some(Value::String(d)) => match library::clean_description(Some(d)) {
            Ok(d) => Some(d),
            Err(e) => return lib_err(&e),
        },
        Some(_) => {
            return coded(
                StatusCode::BAD_REQUEST,
                code::BAD_REQUEST,
                "`description` is a string or null",
                None,
            )
        }
    };
    let app2 = app.clone();
    let out = tokio::task::spawn_blocking(move || {
        let lib = &app2.library;
        let now = lib.update(&name, new_name.as_deref(), description)?;
        Ok::<_, LibError>(lib.row(&now, Some(&app2.presets), RECORDINGS_URL))
    })
    .await;
    match out {
        Ok(Ok(Some(row))) => Json(row).into_response(),
        Ok(Ok(None)) => coded(StatusCode::NOT_FOUND, code::NOT_FOUND, "no such recording", None),
        Ok(Err(e)) => lib_err(&e),
        Err(e) => err(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

/// `POST /api/recordings/{name}/verify`: starts the verification of a recording in the background (one at a
/// time) and answers its row (`202`), whose `verification` says `running` and its `progress` from then on.
async fn verify_recording(State(app): State<Arc<App>>, UrlPath(name): UrlPath<String>) -> Response {
    if app.opts.offline {
        return offline();
    }
    let name = match route_name(&name) {
        Ok(n) => n,
        Err(e) => return lib_err(&e),
    };
    let deps = BuildDeps {
        tape_cache: Some(app.tape_cache.clone()),
        ..BuildDeps::default()
    };
    let app2 = app.clone();
    let out = tokio::task::spawn_blocking(move || {
        let lib = &app2.library;
        lib.start_verify(&name, app2.presets.clone(), deps)?;
        Ok::<_, LibError>(lib.row(&name, Some(&app2.presets), RECORDINGS_URL))
    })
    .await;
    match out {
        Ok(Ok(Some(row))) => (StatusCode::ACCEPTED, Json(row)).into_response(),
        Ok(Ok(None)) => coded(StatusCode::NOT_FOUND, code::NOT_FOUND, "no such recording", None),
        Ok(Err(e)) => lib_err(&e),
        Err(e) => err(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

/// `(start, end_inclusive)` of a single `bytes=` range over a file of `len` bytes; `Err(())` when
/// unsatisfiable; `Ok(None)` when there is no usable range header.
fn parse_range(h: Option<&HeaderValue>, len: u64) -> std::result::Result<Option<(u64, u64)>, ()> {
    let Some(text) = h.and_then(|v| v.to_str().ok()) else {
        return Ok(None);
    };
    let Some(spec) = text.trim().strip_prefix("bytes=") else {
        return Ok(None);
    };
    if spec.contains(',') {
        return Ok(None);
    }
    let Some((a, b)) = spec.split_once('-') else {
        return Ok(None);
    };
    let (a, b) = (a.trim(), b.trim());
    let range = if a.is_empty() {
        let n: u64 = b.parse().map_err(|_| ())?;
        if n == 0 || len == 0 {
            return Err(());
        }
        (len.saturating_sub(n), len - 1)
    } else {
        let start: u64 = a.parse().map_err(|_| ())?;
        let end = if b.is_empty() {
            len.saturating_sub(1)
        } else {
            b.parse::<u64>().map_err(|_| ())?.min(len.saturating_sub(1))
        };
        if start >= len || end < start {
            return Err(());
        }
        (start, end)
    };
    Ok(Some(range))
}

fn file_body(path: PathBuf, start: u64, len: u64) -> Body {
    use std::io::{Read, Seek, SeekFrom};
    let stream = futures_util::stream::unfold((None::<std::fs::File>, start, len), move |(f, at, left)| {
        let path = path.clone();
        async move {
            if left == 0 {
                return None;
            }
            let res = tokio::task::spawn_blocking(move || -> std::io::Result<(std::fs::File, Vec<u8>)> {
                let mut f = match f {
                    Some(f) => f,
                    None => {
                        let mut f = std::fs::File::open(&path)?;
                        f.seek(SeekFrom::Start(at))?;
                        f
                    }
                };
                let mut buf = vec![0u8; left.min(256 * 1024) as usize];
                f.read_exact(&mut buf)?;
                Ok((f, buf))
            })
            .await;
            match res {
                Ok(Ok((f, buf))) => {
                    let n = buf.len() as u64;
                    Some((
                        Ok::<Bytes, std::io::Error>(Bytes::from(buf)),
                        (Some(f), at + n, left - n),
                    ))
                }
                Ok(Err(e)) => Some((Err(e), (None, at, 0))),
                Err(e) => Some((Err(std::io::Error::other(e)), (None, at, 0))),
            }
        }
    });
    Body::from_stream(stream)
}

async fn get_recording(State(app): State<Arc<App>>, UrlPath(name): UrlPath<String>, headers: HeaderMap) -> Response {
    let name = match recording::library_name(&name) {
        Ok(n) if n == name => n,
        _ => return err(StatusCode::BAD_REQUEST, "not a recording name"),
    };
    let path = app.settings.library_dir.join(&name);
    let Ok(meta) = std::fs::metadata(&path) else {
        return err(StatusCode::NOT_FOUND, format!("no recording {name}"));
    };
    if !meta.is_file() {
        return err(StatusCode::NOT_FOUND, format!("no recording {name}"));
    }
    let len = meta.len();
    let base = |status: StatusCode| {
        Response::builder()
            .status(status)
            .header(header::ACCEPT_RANGES, "bytes")
            .header(header::CONTENT_TYPE, "application/octet-stream")
    };
    match parse_range(headers.get(header::RANGE), len) {
        Err(()) => base(StatusCode::RANGE_NOT_SATISFIABLE)
            .header(header::CONTENT_RANGE, format!("bytes */{len}"))
            .body(Body::empty())
            .unwrap_or_else(|e| err(StatusCode::INTERNAL_SERVER_ERROR, e)),
        Ok(None) => base(StatusCode::OK)
            .header(header::CONTENT_LENGTH, len)
            .header(header::CONTENT_DISPOSITION, format!("attachment; filename=\"{name}\""))
            .body(file_body(path, 0, len))
            .unwrap_or_else(|e| err(StatusCode::INTERNAL_SERVER_ERROR, e)),
        Ok(Some((a, b))) => base(StatusCode::PARTIAL_CONTENT)
            .header(header::CONTENT_LENGTH, b - a + 1)
            .header(header::CONTENT_RANGE, format!("bytes {a}-{b}/{len}"))
            .body(file_body(path, a, b - a + 1))
            .unwrap_or_else(|e| err(StatusCode::INTERNAL_SERVER_ERROR, e)),
    }
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct WsQuery {
    from_q: Option<u64>,
    history_s: Option<u64>,
}

async fn ws_session(
    State(app): State<Arc<App>>,
    UrlPath(id): UrlPath<String>,
    Query(q): Query<WsQuery>,
    ws: WebSocketUpgrade,
) -> Response {
    let Some(s) = app.session(&id) else {
        return err(StatusCode::NOT_FOUND, format!("no session {id}"));
    };
    let quantum = s.desc().spec.duration_ns.min(EngineConfig::default().quantum_ns).max(1);
    let history_q = q.history_s.unwrap_or(app.settings.history_s) as i64 * SECOND_NS / quantum;
    let from_q = q
        .from_q
        .unwrap_or_else(|| s.hub().stats().end_q.saturating_sub(history_q.max(0) as u64));
    // a client that names `from_q` already has what comes before it, events included
    let seen_before_ns = q.from_q.map(|fq| boundary_ns(fq, quantum));
    ws.on_upgrade(move |socket| client(socket, s, from_q, seen_before_ns, quantum))
}

/// Start of quantum `q` in ns (saturating).
fn boundary_ns(q: u64, quantum_ns: i64) -> i64 {
    i64::try_from(q)
        .ok()
        .and_then(|q| q.checked_mul(quantum_ns))
        .unwrap_or(i64::MAX)
}

/// Whether `m` is an event the client already has: one of the history older than `seen_before_ns`. The
/// stream is in time order, so a client that received the frames up to a boundary received every event
/// stamped before it; an event stamped at the boundary itself may have come after the last frame it got,
/// and goes out again.
fn already_seen(m: &Msg, seen_before_ns: Option<i64>) -> bool {
    let Some(before) = seen_before_ns else { return false };
    if !matches!(m.env, Envelope::Event) {
        return false;
    }
    wire::decode_value(&m.bytes)
        .ok()
        .and_then(|v| v.get("ts").and_then(Value::as_f64))
        .is_some_and(|ts| ts < before as f64)
}

/// What the reader of a client hands to its writer.
enum Outgoing {
    Bytes(Bytes),
    /// Restart the stream at a quantum, with the feeds wanted (`None` = every feed).
    Resubscribe(u64, Option<BTreeSet<u8>>),
}

/// Continuity of the frames sent to one client, per feed and instrument (protocol §2.5): a frame goes out if it
/// is a key frame or continues the last one sent of its instrument; after a gap nothing of that instrument goes
/// out until its next key frame. The frames of instrument 1 cover the quanta that the frame of instrument 0
/// before them covered: kept apart, neither is taken for a repetition of the other.
#[derive(Default)]
struct Continuity {
    /// Per feed and instrument: one past the last quantum sent, and whether the client can take an ordinary
    /// frame.
    feeds: BTreeMap<(u8, u8), (u64, bool)>,
}

impl Continuity {
    /// Whether to send `m`; `Some(true)` asks for a key frame.
    fn admit(&mut self, m: &Msg) -> (bool, bool) {
        let Envelope::Frame { feed, inst, q0, n, key } = m.env else {
            return (true, false);
        };
        let end = q0 + u64::from(n);
        // a client that starts without a key frame (nothing recorded to send) asks for one at once
        let fresh = !self.feeds.contains_key(&(feed, inst));
        let st = self.feeds.entry((feed, inst)).or_insert((0, false));
        if key {
            *st = (end, true);
            return (true, false);
        }
        if st.1 && q0 == st.0 {
            st.0 = end;
            return (true, false);
        }
        if st.1 && end <= st.0 {
            // already sent (history and live overlap after a resubscription)
            return (false, false);
        }
        let first_miss = st.1 || fresh;
        st.1 = false;
        (false, first_miss)
    }

    fn lost(&mut self) {
        for st in self.feeds.values_mut() {
            st.1 = false;
        }
    }
}

/// Handles one control message of a client. The operation is handed to the session at once, so that
/// the session sees the messages of a client in order; the `ack` is sent when the session answers, which
/// for a rebuild comes after the swap, without holding up the next messages.
fn control(text: &str, s: &Arc<Session>, out: &mpsc::Sender<Outgoing>) {
    let parsed: Option<Value> = serde_json::from_str(text).ok();
    let id = parsed
        .as_ref()
        .and_then(|v| v.get("id"))
        .cloned()
        .unwrap_or(Value::Null);
    let refuse = |r: Refused| {
        let out = out.clone();
        let id = id.clone();
        tokio::spawn(async move { send_ack(&out, &id, Err(r)).await });
    };
    let Some(v) = parsed
        .as_ref()
        .filter(|v| v.get("op").and_then(Value::as_str).is_some())
    else {
        return refuse(Refused::bad("malformed control message: expected {id, op, ...}"));
    };
    let op = v["op"].as_str().unwrap_or("");
    let num = |k: &str| v.get(k).and_then(Value::as_f64);
    let op = match op {
        "play" => Ok(Op::Play),
        "pause" => Ok(Op::Pause),
        "speed" => num("x").map(Op::Speed).ok_or_else(|| Refused::bad("speed needs `x`")),
        "step" => match num("quanta") {
            Some(n) if n >= 1.0 && n.fract() == 0.0 && n <= f64::from(u32::MAX) => Ok(Op::Step(n as u32)),
            _ => Err(Refused::bad("step needs a positive integer `quanta`")),
        },
        "inject" => match v.get("action") {
            Some(a) if a.is_object() => Ok(Op::Inject(a.clone())),
            _ => Err(Refused::bad("inject needs an `action` object")),
        },
        "fork" => Ok(Op::Fork(v.get("on").and_then(Value::as_bool).unwrap_or(true))),
        "respec" => {
            let overrides = match v.get("overrides") {
                None | Some(Value::Null) => Ok(None),
                Some(Value::Object(m)) => Ok(Some(m.clone())),
                Some(_) => Err(Refused::bad(
                    "`overrides` must be an object of parameter ids and values",
                )),
            };
            let seats = match v.get("seats") {
                None | Some(Value::Null) => Ok(None),
                Some(x) => x
                    .as_u64()
                    .map(|n| Some(n as usize))
                    .ok_or_else(|| Refused::bad("`seats` must be a whole number")),
            };
            let seed = match v.get("seed") {
                None | Some(Value::Null) => Ok(None),
                Some(x) => x
                    .as_u64()
                    .map(Some)
                    .ok_or_else(|| Refused::bad("`seed` must be a whole number")),
            };
            overrides.and_then(|overrides| {
                seats.and_then(|seats| {
                    seed.map(|seed| Op::Respec {
                        overrides,
                        seats,
                        seed,
                        twin: v.get("twin").and_then(Value::as_bool).unwrap_or(false),
                    })
                })
            })
        }
        "seek" => match v.get("t_ns").and_then(Value::as_i64) {
            Some(t) => Ok(Op::Seek(t)),
            None => Err(Refused::bad("seek needs an integer `t_ns`")),
        },
        "unschedule" => match (
            v.get("at_ns").and_then(Value::as_i64),
            v.get("kind").and_then(Value::as_str),
        ) {
            (Some(at_ns), Some(kind)) => Ok(Op::Unschedule {
                at_ns,
                kind: kind.to_string(),
            }),
            _ => Err(Refused::bad("unschedule needs `at_ns` and `kind`")),
        },
        "subscribe" => {
            let from_q = v.get("from_q").and_then(Value::as_u64).unwrap_or(0);
            let feeds = match v.get("feeds") {
                None | Some(Value::Null) => Ok(None),
                Some(Value::Array(fs)) => fs
                    .iter()
                    .map(|f| match f.as_u64() {
                        Some(n @ 0..=1) => Ok(n as u8),
                        _ => Err(Refused::bad(format!(
                            "unknown feed {f}: the feeds are 0 and, with a twin, 1"
                        ))),
                    })
                    .collect::<std::result::Result<BTreeSet<u8>, Refused>>()
                    .map(Some),
                Some(_) => Err(Refused::bad("`feeds` must be a list of feed ids")),
            };
            match feeds {
                Ok(feeds) => {
                    let out = out.clone();
                    let id = id.clone();
                    tokio::spawn(async move {
                        let _ = out.send(Outgoing::Resubscribe(from_q, feeds)).await;
                        send_ack(&out, &id, Ok(Value::Null)).await
                    });
                }
                Err(r) => refuse(r),
            }
            return;
        }
        other => Err(Refused::bad(format!("unknown op {other:?}"))),
    };
    match op {
        Ok(op) => {
            let rx = s.send(op);
            let out = out.clone();
            tokio::spawn(async move {
                let reply = rx.await.unwrap_or_else(|_| Err(Refused::bad("the session ended")));
                send_ack(&out, &id, reply).await
            });
        }
        Err(r) => refuse(r),
    }
}

/// The `data` of an accepted `ack` (protocol §3): `{scheduled: true, at_ns}` for an action held for later,
/// `{at_ns}` for a `perp_shock` (the instant it takes, picked by the server when absent).
fn ack_data(reply: &Value) -> Option<Value> {
    if reply.get("scheduled") == Some(&Value::Bool(true)) {
        return Some(json!({"scheduled": true, "at_ns": reply["at_ns"]}));
    }
    (reply["action"]["kind"] == "perp_shock" && reply["at_ns"].is_i64()).then(|| json!({"at_ns": reply["at_ns"]}))
}

async fn send_ack(out: &mpsc::Sender<Outgoing>, id: &Value, reply: session::Reply) -> Result<()> {
    let ack = match &reply {
        Ok(v) => {
            let mut a = wire::ack(id, true, None);
            if let Some(d) = ack_data(v) {
                a["data"] = d;
            }
            a
        }
        Err(r) => wire::refusal_ack(id, r),
    };
    let bytes = wire::encode_value(&ack)?;
    out.send(Outgoing::Bytes(Bytes::from(bytes)))
        .await
        .map_err(|_| anyhow::anyhow!("client gone"))
}

async fn client(socket: WebSocket, s: Arc<Session>, from_q: u64, mut seen_before_ns: Option<i64>, quantum_ns: i64) {
    let (mut sink, mut stream) = socket.split();
    let (tx, mut ctl) = mpsc::channel::<Outgoing>(64);
    let reader_session = s.clone();
    let reader = tokio::spawn(async move {
        while let Some(Ok(msg)) = stream.next().await {
            match msg {
                Message::Text(t) => control(t.as_str(), &reader_session, &tx),
                Message::Close(_) => break,
                _ => {}
            }
        }
    });
    let hub = s.hub().clone();
    let (hist, mut rx, hello) = hub.subscribe(from_q);
    if sink.send(Message::Binary(hello)).await.is_err() {
        reader.abort();
        return;
    }
    // the state now: the status events of the history may be older than what the client asked for
    if let Some(ev) = s.status_event() {
        if sink.send(Message::Binary(ev)).await.is_err() {
            reader.abort();
            return;
        }
    }
    // the phases in force (protocol §2.5): a history opens with them (its chunk does); without one, they go now
    if hist.is_empty() {
        for ev in hub.phases_in_force() {
            if sink.send(Message::Binary(ev)).await.is_err() {
                reader.abort();
                return;
            }
        }
    }
    let mut parts: VecDeque<HistPart> = hist.into();
    let mut feeds: Option<BTreeSet<u8>> = None;
    let mut queue: VecDeque<Msg> = VecDeque::new();
    let mut cont = Continuity::default();
    loop {
        if queue.is_empty() {
            if let Some(part) = parts.pop_front() {
                match part {
                    HistPart::Mem(m) => queue.extend(m),
                    HistPart::Chunk(row) => {
                        let h = hub.clone();
                        if let Ok(Ok(m)) = tokio::task::spawn_blocking(move || h.read_chunk(&row)).await {
                            queue.extend(m);
                        }
                    }
                }
                continue;
            }
        }
        let send: Option<Msg> = tokio::select! {
            biased;
            out = ctl.recv() => match out {
                None => break,
                Some(Outgoing::Bytes(b)) => {
                    if sink.send(Message::Binary(b)).await.is_err() {
                        break;
                    }
                    None
                }
                Some(Outgoing::Resubscribe(q, f)) => {
                    // the client has the description already: the `hello`s within the history follow
                    let (h, r, _) = hub.subscribe(q);
                    feeds = f;
                    parts = h.into();
                    queue.clear();
                    rx = r;
                    cont = Continuity::default();
                    seen_before_ns = Some(boundary_ns(q, quantum_ns));
                    None
                }
            },
            m = async { queue.pop_front() }, if !queue.is_empty() => m.filter(|m| !already_seen(m, seen_before_ns)),
            r = rx.recv(), if queue.is_empty() && parts.is_empty() => match r {
                Ok(m) => Some(m),
                Err(RecvError::Lagged(_)) => {
                    cont.lost();
                    hub.request_key();
                    None
                }
                Err(RecvError::Closed) => break,
            },
        };
        if let Some(m) = send {
            if let (Envelope::Frame { feed, .. }, Some(fs)) = (&m.env, &feeds) {
                if !fs.contains(feed) {
                    continue;
                }
            }
            let (ok, want_key) = cont.admit(&m);
            if want_key {
                hub.request_key();
            }
            if ok && sink.send(Message::Binary(m.bytes)).await.is_err() {
                break;
            }
        }
    }
    reader.abort();
    let _ = sink.close().await;
}

fn content_type(path: &Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()).unwrap_or("") {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" | "map" => "application/json",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "ico" => "image/x-icon",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "wasm" => "application/wasm",
        "txt" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

async fn static_file(State(app): State<Arc<App>>, uri: Uri) -> Response {
    let path = uri.path();
    if path.starts_with("/api/") || path.starts_with("/ws/") {
        return err(StatusCode::NOT_FOUND, format!("no route {path}"));
    }
    let Some(web) = app.opts.web_dir.clone() else {
        return err(StatusCode::NOT_FOUND, "no front end is served (start with --web <dir>)");
    };
    let rel = Path::new(path.trim_start_matches('/'));
    if rel.components().any(|c| !matches!(c, Component::Normal(_))) {
        return err(StatusCode::BAD_REQUEST, "bad path");
    }
    let mut file = web.join(rel);
    if !file.is_file() {
        // the routes of the single-page application all load index.html
        if rel.as_os_str().is_empty() || rel.extension().is_none() {
            file = web.join("index.html");
        } else {
            return err(StatusCode::NOT_FOUND, format!("no file {path}"));
        }
    }
    match tokio::fs::read(&file).await {
        Ok(body) => ([(header::CONTENT_TYPE, content_type(&file))], body).into_response(),
        Err(_) => err(StatusCode::NOT_FOUND, format!("no file {path}")),
    }
}

/// The router of a server.
pub fn router(app: Arc<App>) -> Router {
    let debug = if app.opts.debug_api {
        Router::new().route("/api/sessions/{id}/debug/book", get(debug_book))
    } else {
        Router::new()
    };
    debug
        .route("/api/meta", get(meta))
        .route("/api/validate", post(validate))
        .route("/api/sessions", get(list_sessions).post(create_session))
        .route("/api/sessions/{id}", axum::routing::delete(delete_session))
        .route("/api/sessions/{id}/save", post(save_session))
        .route("/api/real", post(convert_real))
        .route(
            "/api/recordings",
            get(list_recordings)
                .post(import_recording)
                .layer(DefaultBodyLimit::disable()),
        )
        .route(
            "/api/recordings/{name}",
            get(get_recording).delete(delete_recording).patch(patch_recording),
        )
        .route("/api/recordings/{name}/info", get(recording_info))
        .route("/api/recordings/{name}/verify", post(verify_recording))
        .route("/ws/sessions/{id}", get(ws_session))
        .fallback(static_file)
        .layer(middleware::from_fn_with_state(app.clone(), check_request))
        .with_state(app)
}

/// Removes the recordings of sessions that were never saved (left by a previous run).
pub fn clean_state_dir(dir: &Path) -> usize {
    let mut n = 0;
    for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        if name.starts_with("s-") && e.path().is_dir() && std::fs::remove_dir_all(e.path()).is_ok() {
            n += 1;
        }
    }
    n
}

/// Runs the server until Ctrl-C (or SIGTERM).
///
/// # Errors
/// Fails if the address is not a loopback one (without `allow_remote`) or cannot be bound.
pub fn serve(settings: Settings, opts: ServeOptions) -> Result<()> {
    if !opts.addr.ip().is_loopback() && !opts.allow_remote {
        bail!(
            "{} is not a loopback address: the server only listens on 127.0.0.1 (reach it through an SSH tunnel)",
            opts.addr
        );
    }
    std::fs::create_dir_all(&settings.state_dir)
        .with_context(|| format!("creating {}", settings.state_dir.display()))?;
    let cleaned = clean_state_dir(&settings.state_dir);
    if cleaned > 0 {
        eprintln!("removed {cleaned} unsaved session recording(s) of a previous run");
    }
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .thread_name("dash-io")
        .build()?;
    let send_buffer = settings.socket_send_buffer;
    let app = Arc::new(App::new(settings, opts.clone()));
    for p in &app.presets.list {
        match &p.missing {
            None => eprintln!("preset {:<24} available", p.id),
            Some(why) => eprintln!("preset {:<24} unavailable: {why}", p.id),
        }
    }
    let app2 = app.clone();
    rt.block_on(async move {
        let socket = if opts.addr.is_ipv4() {
            tokio::net::TcpSocket::new_v4()?
        } else {
            tokio::net::TcpSocket::new_v6()?
        };
        socket.set_reuseaddr(true)?;
        if send_buffer > 0 {
            socket.set_send_buffer_size(send_buffer)?;
        }
        socket.bind(opts.addr).with_context(|| format!("binding {}", opts.addr))?;
        let listener = socket.listen(256)?;
        let local = listener.local_addr()?;
        app2.set_port(local.port());
        println!("listening on http://{local}");
        use std::io::Write;
        let _ = std::io::stdout().flush();
        axum::serve(listener, router(app2))
            .with_graceful_shutdown(async {
                let ctrl_c = tokio::signal::ctrl_c();
                let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).ok();
                tokio::select! {
                    _ = ctrl_c => {},
                    _ = async { match term.as_mut() { Some(t) => { t.recv().await; } None => std::future::pending::<()>().await } } => {},
                }
            })
            .await?;
        anyhow::Ok(())
    })?;
    app.close_all();
    rt.shutdown_timeout(std::time::Duration::from_secs(2));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ranges_follow_rfc_9110() {
        let h = |s: &str| HeaderValue::from_str(s).unwrap();
        assert_eq!(parse_range(Some(&h("bytes=0-9")), 100), Ok(Some((0, 9))));
        assert_eq!(parse_range(Some(&h("bytes=90-")), 100), Ok(Some((90, 99))));
        assert_eq!(parse_range(Some(&h("bytes=-10")), 100), Ok(Some((90, 99))));
        assert_eq!(parse_range(Some(&h("bytes=95-200")), 100), Ok(Some((95, 99))));
        assert_eq!(parse_range(Some(&h("bytes=100-")), 100), Err(()));
        assert_eq!(parse_range(Some(&h("bytes=0-1,5-6")), 100), Ok(None));
        assert_eq!(parse_range(None, 100), Ok(None));
    }

    fn frame(q0: u64, key: bool) -> Msg {
        Msg {
            bytes: Bytes::new(),
            env: Envelope::Frame {
                feed: 0,
                inst: 0,
                q0,
                n: 1,
                key,
            },
        }
    }

    #[test]
    fn a_client_resumes_only_at_a_key_frame() {
        let mut c = Continuity::default();
        assert_eq!(c.admit(&frame(3, false)), (false, true));
        assert_eq!(c.admit(&frame(4, false)), (false, false));
        assert_eq!(c.admit(&frame(4, true)), (true, false));
        assert_eq!(c.admit(&frame(5, false)), (true, false));
        assert_eq!(c.admit(&frame(5, false)), (false, false));
        // a gap: refused, and a key frame is asked for once
        assert_eq!(c.admit(&frame(8, false)), (false, true));
        assert_eq!(c.admit(&frame(9, false)), (false, false));
        assert_eq!(c.admit(&frame(10, true)), (true, false));
        c.lost();
        assert_eq!(c.admit(&frame(11, false)), (false, false));
        assert_eq!(
            c.admit(&Msg {
                bytes: Bytes::new(),
                env: Envelope::Event
            }),
            (true, false)
        );
    }

    fn inst_frame(inst: u8, q0: u64, key: bool) -> Msg {
        Msg {
            bytes: Bytes::new(),
            env: Envelope::Frame {
                feed: 0,
                inst,
                q0,
                n: 1,
                key,
            },
        }
    }

    #[test]
    fn continuity_is_kept_per_instrument() {
        let mut c = Continuity::default();
        assert_eq!(c.admit(&inst_frame(0, 10, true)), (true, false));
        // instrument 1 starts without a key frame: it waits for its own, whatever instrument 0 does
        assert_eq!(c.admit(&inst_frame(1, 10, false)), (false, true));
        assert_eq!(c.admit(&inst_frame(0, 11, false)), (true, false));
        assert_eq!(c.admit(&inst_frame(1, 11, true)), (true, false));
        // the ordinary frames of instrument 1 cover the quanta instrument 0 just covered: not a repetition
        for q in 12..15 {
            assert_eq!(c.admit(&inst_frame(0, q, false)), (true, false));
            assert_eq!(c.admit(&inst_frame(1, q, false)), (true, false), "instrument 1 at {q}");
        }
        assert_eq!(c.admit(&inst_frame(1, 14, false)), (false, false), "already sent");
    }

    /// The frames of a feed with two instruments whose key frames never fall together: instrument 0 has one
    /// every 50 quanta from 0, instrument 1 every 50 quanta from 25.
    fn two_instruments(q: u64) -> [Msg; 2] {
        [0u8, 1].map(|inst| {
            let key = q % 50 == if inst == 0 { 0 } else { 25 };
            let f = wire::Frame {
                t: "f".into(),
                feed: 0,
                inst: (inst != 0).then_some(inst),
                q0: q,
                n: 1,
                l1: wire::L1 {
                    bb_i32: wire::bin([-1i32]),
                    bq_f64: wire::bin([1.0f64]),
                    ba_i32: wire::bin([1i32]),
                    aq_f64: wire::bin([1.0f64]),
                },
                book: key.then(|| wire::BookRows {
                    key: Some(true),
                    k_u16: wire::bin([0u16, 0]),
                    s_i8: wire::bin([1i8, -1]),
                    p_i32: wire::bin([-1i32, 1]),
                    q_f64: wire::bin([1.0f64, 1.0]),
                }),
                ..wire::Frame::default()
            };
            Msg {
                bytes: Bytes::from(wire::encode_frame(&f).unwrap()),
                env: f.envelope(),
            }
        })
    }

    fn phase(ts: i64, inst: u8, phase: &str) -> Msg {
        Msg {
            bytes: Bytes::from(
                wire::encode_value(&crate::instrument::phase_event(ts, 0, inst, phase, None, None)).unwrap(),
            ),
            env: Envelope::Event,
        }
    }

    /// Instrument 1 of a live session over the WebSocket and in its recording: its ordinary frames reach the
    /// client, every chunk starts with a key frame of instrument 0, and every chunk after the first opens with
    /// the phases in force (protocol §2.5, §4).
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn two_instruments_reach_a_client_and_the_recording_with_the_phases_in_force() {
        const Q: i64 = 100_000_000;
        let dir = std::env::temp_dir().join(format!("mldash-two-instruments-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let settings = Settings {
            state_dir: dir.join("live"),
            library_dir: dir.join("library"),
            ..Settings::default()
        };
        let opts = ServeOptions {
            addr: "127.0.0.1:0".parse().unwrap(),
            web_dir: None,
            offline: false,
            max_live: 1,
            allow_remote: false,
            debug_api: false,
            allow_origins: Vec::new(),
        };
        let app = Arc::new(App::new(settings, opts));
        let req = SessionRequest {
            preset: Some("sintetico".into()),
            duration_s: Some(60.0),
            warmup_s: Some(0.0),
            ..SessionRequest::default()
        };
        let desc = app.presets.resolve(&req, "s-two").unwrap();
        let hello = json!({"t": "hello", "proto": wire::PROTO, "session": {"id": "s-two", "kind": "live",
                           "quantum_ns": Q, "feeds": [{"feed": 0, "instruments": [{"inst": 0}, {"inst": 1}]}]}});
        let hub = Arc::new(
            crate::hub::Hub::new(
                &dir.join("s-two"),
                hello.clone(),
                Bytes::from(wire::encode_value(&hello).unwrap()),
                HubOptions::default(),
            )
            .unwrap(),
        );
        let info = Arc::new(Mutex::new(session::Info {
            state: SessionState::Running,
            now_ns: 0,
            speed: 1.0,
            error: None,
            verify: None,
            achieved_speed: 0.0,
            rebuild: None,
            spec: Value::Null,
            injections: Vec::new(),
            feeds: 1,
            last_rebuild: None,
            compare: None,
        }));
        let (tx, _rx) = std::sync::mpsc::channel();
        let s = Session::from_parts(desc, tx, hub.clone(), info, Arc::new(Mutex::new(Vec::new())));
        app.sessions().insert("s-two".into(), s);
        // the history: instrument 0 halted at 3 s, instrument 1 in an auction from 14 s
        for q in 0..250u64 {
            match q {
                30 => hub.publish(phase(30 * Q, 0, crate::instrument::PHASE_HALTED)),
                140 => hub.publish(phase(140 * Q, 1, crate::instrument::PHASE_AUCTION)),
                _ => {}
            }
            for m in two_instruments(q) {
                hub.publish(m);
            }
        }
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        app.set_port(addr.port());
        let routes = router(app.clone());
        let server = tokio::spawn(async move { axum::serve(listener, routes).await });
        // 5 s of history: from the chunk that opens at 20 s, which has not been cut yet
        let (mut ws, _) = tokio_tungstenite::connect_async(format!("ws://{addr}/ws/sessions/s-two?history_s=5"))
            .await
            .unwrap();
        // the live stream goes on, across the cut of a chunk at 30 s
        for q in 250..320u64 {
            for m in two_instruments(q) {
                hub.publish(m);
            }
        }
        let mut frames: Vec<(u8, u64, bool)> = Vec::new();
        let mut events: Vec<Value> = Vec::new();
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(30);
        while !frames.contains(&(1, 319, false)) {
            let msg = tokio::time::timeout_at(deadline, ws.next())
                .await
                .expect("the stream in time");
            let Some(Ok(tokio_tungstenite::tungstenite::Message::Binary(b))) = msg else {
                continue;
            };
            match wire::peek(&b).unwrap() {
                Envelope::Frame { inst, q0, key, .. } => frames.push((inst, q0, key)),
                Envelope::Event => events.push(wire::decode_value(&b).unwrap()),
                _ => {}
            }
        }
        // before the first frame: the state now, then the phases in force at the head of the chunk
        let phases: Vec<(u64, String)> = events
            .iter()
            .filter(|e| e["kind"] == "phase")
            .map(|e| {
                (
                    e["inst"].as_u64().unwrap_or(0),
                    e["phase"].as_str().unwrap().to_string(),
                )
            })
            .collect();
        assert_eq!(phases, [(0, "halted".to_string()), (1, "auction".to_string())]);
        // instrument 0 from its key frame at 20 s; instrument 1 from its own at 22.5 s, then every ordinary frame
        let of = |inst: u8| -> Vec<u64> { frames.iter().filter(|f| f.0 == inst).map(|f| f.1).collect() };
        assert_eq!(of(0), (200..320).collect::<Vec<_>>());
        assert_eq!(of(1), (225..320).collect::<Vec<_>>());
        assert!(frames.iter().filter(|f| f.0 == 1 && !f.2).count() > 80);
        assert_eq!(frames[0], (0, 200, true));
        server.abort();

        // the recording: chunks at 0, 10, 20 and 30 s, each opened by a key frame of instrument 0, those after
        // the first by the phases in force before it; the ordinary frames of instrument 1 are in it
        hub.finish();
        let out = dir.join("two.mlrec");
        hub.save(&out, &hello, serde_json::Map::new()).unwrap();
        let r = recording::Reader::open(&out).unwrap();
        assert_eq!(r.chunks.iter().map(|c| c.q0).collect::<Vec<_>>(), [0, 100, 200, 300]);
        let mut inst1 = 0;
        for i in 0..r.chunks.len() {
            let chunk = r.chunk(i).unwrap();
            let first = chunk
                .iter()
                .position(|m| matches!(wire::peek(m), Ok(Envelope::Frame { .. })))
                .unwrap();
            assert_eq!(
                wire::peek(&chunk[first]).unwrap(),
                Envelope::Frame {
                    feed: 0,
                    inst: 0,
                    q0: r.chunks[i].q0,
                    n: 1,
                    key: true
                }
            );
            let lead: Vec<String> = chunk[..first]
                .iter()
                .map(|m| {
                    wire::decode_value(m).unwrap()["phase"]
                        .as_str()
                        .unwrap_or("")
                        .to_string()
                })
                .collect();
            let want: &[&str] = match i {
                0 => &[],
                1 => &["halted"],
                _ => &["halted", "auction"],
            };
            assert_eq!(lead, want, "chunk {i}");
            inst1 += chunk
                .iter()
                .filter(|m| {
                    matches!(
                        wire::peek(m),
                        Ok(Envelope::Frame {
                            inst: 1,
                            key: false,
                            ..
                        })
                    )
                })
                .count();
        }
        assert_eq!(inst1, 320 - 6, "every ordinary frame of instrument 1");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
