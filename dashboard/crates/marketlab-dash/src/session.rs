//! A live session: a simulation thread that owns the engine (a world is not `Send`), paces it against
//! the wall clock and publishes its messages to the session's [`Hub`].
//!
//! ```text
//! build the engine (the thread that builds the world runs it)
//! warm-up: advance at full speed to warmup_ns, publishing frames and progress events
//! loop:
//!   take the control messages (blocking while paused or finished)
//!   playing: target = sim time the wall clock asks for; step quantum by quantum up to it (at most
//!            ~30 ms of wall time per round); flush the frame when caught up or ~50 ms after the last
//!            flush (at 1x one quantum per frame; faster, several)
//!   at the horizon: flush, `verify` event with the hashes, status `finished`
//! ```
//!
//! A panic inside the engine, or while the thread handles a control message, ends that session with an
//! `error` event; the process goes on.
//!
//! While paced, every frame carries `due_ms`: the wall-clock instant (ms since the Unix epoch) at which
//! the end of its last quantum was due, so that a client on the same machine can tell how late what it
//! shows is (protocol §2.2).
//!
//! **Rebuilds** (protocol §3.1). A `respec`, a `perp_shock` and the first `large_order` of a session
//! without seats need worlds built anew from `t = 0`. A second thread, started for the rebuild and
//! ended with it, builds and replays every world the session will have after the swap (A' and, with a
//! twin, B: a world cannot move between threads, so the twin is replayed too) while the session goes on.
//! The session publishes how far the rebuild is (`status` `materialising` with `progress`) and the
//! rebuild chases the boundary the session shows. When it has caught up, the session stops at its
//! boundary, the rebuild steps there and both compare their hashes: the market trajectory of A for a
//! seat or a shock (the prefix before the shock is the same), the event-log hash of every world replayed
//! with the same specification. If they agree, the session hands its state (control channel, hub,
//! pacing) to the rebuild thread, which becomes the simulation thread of the session: it publishes
//! `swap`, a new `hello` and key frames, applies the action that asked for the rebuild and goes on; the
//! old thread ends. There are never more than two simulation threads per session. While a rebuild runs
//! the session does not pass the instant of a pending shock, does not step past the boundary where a held
//! action falls due (the world that stays applies it there, after the swap, so that it ends in the log
//! and in the world shown), does not reach its horizon, and does not run during its warm-up or at maximum
//! speed (the rebuild would never catch up); injections, `fork`, `unschedule` and another `respec` are
//! refused with `busy`. If the handover cannot be completed, the thread that holds the session ends it
//! with an `error` event (the old thread, if the rebuild thread is gone, keeps it and its world).

use crate::engine::{quantum_at, Engine, EngineConfig, Lane, LaneDigest, SessionDesc, Twin, SECOND_NS};
use crate::hub::{Hub, HubOptions, Msg, Snapshot};
use crate::params;
use crate::refusal::{code, Refused};
use crate::wire::{self, Envelope, Frame};
use anyhow::{anyhow, bail, Context, Result};
use bytes::Bytes;
use marketlab_live::BuildDeps;
use serde_derive::Serialize;
use serde_json::{json, Map, Value};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::oneshot;

/// Fastest paced speed.
pub const MAX_SPEED: f64 = 20.0;
/// Most quanta one `step` may ask for.
pub const MAX_STEP: u32 = 36_000;
/// Wall time after which a paced round yields to the control messages.
const ROUND_BUDGET: Duration = Duration::from_millis(30);
/// Wall time after which a frame is flushed even if more quanta could join it.
const FLUSH_EVERY: Duration = Duration::from_millis(50);
/// Wall time between two progress events of the warm-up or of a rebuild.
const PROGRESS_EVERY: Duration = Duration::from_millis(250);
/// How often a session that waits for its rebuild looks at it.
const REBUILD_POLL: Duration = Duration::from_millis(10);
/// Simulated time a rebuild replays between two looks at the boundary it chases.
const CHASE_SLICE_NS: i64 = SECOND_NS;
/// Rebuild speed assumed before the session has measured its own (simulated per wall second).
const DEFAULT_REBUILD_RATE: f64 = 20.0;

/// A control message for the simulation thread.
#[derive(Debug)]
pub enum Op {
    /// Start or resume the pacing.
    Play,
    /// Stop the pacing.
    Pause,
    /// Pacing factor; 0 = as fast as possible.
    Speed(f64),
    /// Advance a paused session by that many quanta.
    Step(u32),
    /// Apply an action.
    Inject(Value),
    /// Keep or drop the counterfactual twin.
    Fork(bool),
    /// Rebuild with other parameters, seats or both (protocol §3.1).
    Respec {
        /// The new overrides (`None` = unchanged; empty = the preset's values).
        overrides: Option<Map<String, Value>>,
        /// The new number of seats (`None` = unchanged).
        seats: Option<usize>,
        /// The new seed (`None` = unchanged; a `seed` among the overrides is overridden by it).
        seed: Option<u64>,
        /// Keep the replaced world as the twin.
        twin: bool,
    },
    /// Withdraw the actions of `kind` held for `at_ns`.
    Unschedule {
        /// The instant they were held for.
        at_ns: i64,
        /// Their kind.
        kind: String,
    },
    /// Hand over what a saved recording needs ([`SavePoint`]); the file is written off the thread.
    Save(mpsc::SyncSender<SavePoint>),
    /// The book of the kernel at the current boundary (see [`Engine::book_snapshot`]; test routes).
    Book,
    /// Jump to an instant (comparison sessions only, [`crate::compare`]; others refuse it).
    Seek(i64),
    /// End the thread.
    Stop,
}

/// What the simulation thread hands over for a save: the `hello` with the action log so far and the
/// state of the recording at the same boundary.
#[derive(Debug)]
pub struct SavePoint {
    pub(crate) hello: Value,
    pub(crate) snapshot: Snapshot,
}

/// Outcome of a control message: `Ok` with optional details, or why it was refused.
pub type Reply = std::result::Result<Value, Refused>;

pub(crate) struct Command {
    pub(crate) op: Op,
    pub(crate) reply: Option<oneshot::Sender<Reply>>,
}

/// What a session is doing.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum State {
    /// Building its world.
    Building,
    /// Running the warm-up at full speed.
    WarmingUp,
    /// Paced against the wall clock.
    Running,
    /// Paused.
    Paused,
    /// Reached its horizon.
    Finished,
    /// Stopped by an error.
    Failed,
}

/// Public state of a session.
#[derive(Clone, Debug, Serialize)]
pub struct Info {
    /// What it is doing.
    pub state: State,
    /// Current boundary in ns.
    pub now_ns: i64,
    /// Pacing factor (0 = as fast as possible).
    pub speed: f64,
    /// The error that stopped it.
    pub error: Option<String>,
    /// Latest `verify` fields, once finished.
    pub verify: Option<Value>,
    /// Paced speed achieved over the last second.
    pub achieved_speed: f64,
    /// Progress of the rebuild that runs, in [0, 1].
    pub rebuild: Option<f64>,
    /// The specification now: `hello.session.spec` with the action log so far in `actions` (the records a
    /// saved recording carries; protocol §5).
    pub spec: Value,
    /// The action log so far as the library lists the injections of a recording (protocol §7.1).
    pub injections: Vec<Value>,
    /// Number of feeds (2 with a twin).
    pub feeds: usize,
    /// Figures of the last rebuild: `{kind, wall_s, replayed_s, rate, worlds, swap_wait_s}`.
    pub last_rebuild: Option<Value>,
    /// A comparison session: its span and how far its tracks are (see [`crate::compare`]).
    pub compare: Option<Value>,
}

/// Lags measured at every emitted frame while paced (wall time from the instant the frame was due to
/// the instant it was published), for the pacing measurements.
#[derive(Clone, Debug, Default)]
pub struct PaceStats {
    /// Lags in ms, one per paced frame.
    pub lags_ms: Vec<f64>,
    /// Quanta per paced frame.
    pub quanta: Vec<u32>,
}

/// Options of a session besides its description.
#[derive(Clone, Debug)]
pub struct Options {
    /// Cadences of the engine.
    pub engine: EngineConfig,
    /// Recording and broadcast.
    pub hub: HubOptions,
    /// Speed after the warm-up.
    pub speed: f64,
    /// Stay paused after the warm-up.
    pub start_paused: bool,
    /// Directory the session records into (created; removed by [`Session::close`]).
    pub dir: PathBuf,
    /// Make the engine panic at this quantum (tests); a rebuild that swaps at that quantum panics while
    /// it takes the session over instead, and one that has to replay it (a quantum the session already
    /// passed) fails before the swap.
    pub fault_at_q: Option<u64>,
    /// Keep the lag of every paced frame (measurements).
    pub keep_pace_stats: bool,
}

/// The threads of a session: the simulation thread and, while one runs, the rebuild thread.
pub(crate) type Threads = Arc<Mutex<Vec<JoinHandle<()>>>>;

/// A live session. See the module documentation.
pub struct Session {
    /// Session id.
    pub id: String,
    desc: SessionDesc,
    tx: mpsc::Sender<Command>,
    hub: Arc<Hub>,
    info: Arc<Mutex<Info>>,
    pace: Arc<Mutex<PaceStats>>,
    threads: Threads,
    created: Instant,
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

fn panic_text(p: &(dyn std::any::Any + Send)) -> String {
    p.downcast_ref::<&str>()
        .map(|s| s.to_string())
        .or_else(|| p.downcast_ref::<String>().cloned())
        .unwrap_or_else(|| "panic".to_string())
}

fn busy() -> Refused {
    Refused::new(
        code::BUSY,
        "a rebuild of the session is running: wait for its swap",
        None,
    )
}

impl Session {
    /// Builds the session's world on a new simulation thread and starts it (warm-up first). Returns once
    /// the world is built.
    ///
    /// # Errors
    /// Fails if the world cannot be built or the recording directory cannot be created.
    pub fn start(desc: SessionDesc, deps: BuildDeps, opts: Options) -> Result<Arc<Session>> {
        Session::start_with(desc, Vec::new(), deps, opts)
    }

    /// Like [`Session::start`], with an action log replayed first: the session starts at the boundary of
    /// its last record (`POST /api/sessions` with `actions`).
    ///
    /// # Errors
    /// Fails if the world cannot be built, a record is refused, or the recording directory cannot be
    /// created.
    pub fn start_with(desc: SessionDesc, actions: Vec<Value>, deps: BuildDeps, opts: Options) -> Result<Arc<Session>> {
        let (tx, rx) = mpsc::channel::<Command>();
        let (ready_tx, ready_rx) = mpsc::channel::<Result<Arc<Hub>>>();
        let info_slot: Arc<Mutex<Info>> = Arc::new(Mutex::new(Info {
            state: State::Building,
            now_ns: 0,
            speed: opts.speed,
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
        let pace = Arc::new(Mutex::new(PaceStats::default()));
        let threads: Threads = Arc::new(Mutex::new(Vec::new()));
        let (info2, pace2, desc2, threads2) = (info_slot.clone(), pace.clone(), desc.clone(), threads.clone());
        let thread = std::thread::Builder::new()
            .name(format!("session-{}", desc.id))
            .spawn(move || {
                let built = catch_unwind(AssertUnwindSafe(|| -> Result<(Engine, Arc<Hub>)> {
                    let until = match actions.last() {
                        None => 0,
                        Some(r) => r
                            .get("boundary_ns")
                            .and_then(Value::as_i64)
                            .context("action record without `boundary_ns`")?,
                    };
                    let mut engine = Engine::replay(&desc2, actions, None, until, &deps, opts.engine.clone())?;
                    engine.set_fault_at(opts.fault_at_q);
                    let hello = Bytes::from(wire::encode_value(engine.hello())?);
                    let hub = Arc::new(Hub::new(&opts.dir, engine.hello().clone(), hello, opts.hub.clone())?);
                    Ok((engine, hub))
                }));
                let (engine, hub) = match built {
                    Ok(Ok(x)) => x,
                    Ok(Err(e)) => {
                        let _ = ready_tx.send(Err(e));
                        return;
                    }
                    Err(p) => {
                        let _ = ready_tx.send(Err(anyhow!("building the world panicked: {}", panic_text(&*p))));
                        return;
                    }
                };
                {
                    // the session is handed out with its specification and action log
                    let mut i = lock(&info2);
                    i.now_ns = engine.now_ns();
                    world_info(&mut i, &engine);
                }
                let _ = ready_tx.send(Ok(hub.clone()));
                let core = Core::new(&engine, hub, rx, info2, pace2, threads2, deps, &opts);
                let mut runner = Runner::new(core, engine);
                runner.status(Some(("progress", Value::from(0.0))));
                runner.run();
            })
            .context("spawning the simulation thread")?;
        let hub = match ready_rx.recv() {
            Ok(Ok(x)) => x,
            Ok(Err(e)) => {
                let _ = thread.join();
                return Err(e);
            }
            Err(_) => {
                let _ = thread.join();
                bail!("the simulation thread ended before the world was built");
            }
        };
        lock(&threads).push(thread);
        Ok(Arc::new(Session {
            id: desc.id.clone(),
            desc,
            tx,
            hub,
            info: info_slot,
            pace,
            threads,
            created: Instant::now(),
        }))
    }

    /// A session made of parts a thread of its own drives (a comparison session, [`crate::compare`]).
    pub(crate) fn from_parts(
        desc: SessionDesc,
        tx: mpsc::Sender<Command>,
        hub: Arc<Hub>,
        info: Arc<Mutex<Info>>,
        threads: Threads,
    ) -> Arc<Session> {
        Arc::new(Session {
            id: desc.id.clone(),
            desc,
            tx,
            hub,
            info,
            pace: Arc::new(Mutex::new(PaceStats::default())),
            threads,
            created: Instant::now(),
        })
    }

    /// The description the session was created with (a `respec` changes the specification: see
    /// [`Info::spec`]).
    pub fn desc(&self) -> &SessionDesc {
        &self.desc
    }

    /// The hub of the session.
    pub fn hub(&self) -> &Arc<Hub> {
        &self.hub
    }

    /// Public state.
    pub fn info(&self) -> Info {
        lock(&self.info).clone()
    }

    /// The current state as a `status` event (an `error` event for a failed session), for a client that
    /// joins: the status events in the history it gets may be older than what it asked for.
    pub fn status_event(&self) -> Option<Bytes> {
        let info = self.info();
        let mut m = Map::new();
        let state = match info.state {
            _ if info.rebuild.is_some() && info.state != State::Failed => {
                m.insert("progress".into(), Value::from(info.rebuild.unwrap_or(0.0)));
                "materialising"
            }
            State::Building | State::WarmingUp => "warming",
            State::Running => "running",
            State::Paused => "paused",
            State::Finished => "finished",
            State::Failed => {
                m.insert("message".into(), Value::from(info.error.unwrap_or_default()));
                return wire::encode_value(&wire::event(info.now_ns, "error", m))
                    .ok()
                    .map(Bytes::from);
            }
        };
        m.insert("state".into(), Value::from(state));
        m.insert("speed".into(), Value::from(info.speed));
        wire::encode_value(&wire::event(info.now_ns, "status", m))
            .ok()
            .map(Bytes::from)
    }

    /// The pacing measurements so far.
    pub fn pace_stats(&self) -> PaceStats {
        lock(&self.pace).clone()
    }

    /// Wall time since the session was created.
    pub fn age(&self) -> Duration {
        self.created.elapsed()
    }

    /// Sends a control message; the receiver gets the outcome. A session whose thread has ended answers
    /// that it is no longer running.
    pub fn send(&self, op: Op) -> oneshot::Receiver<Reply> {
        let (reply, rx) = oneshot::channel();
        if let Err(mpsc::SendError(cmd)) = self.tx.send(Command { op, reply: Some(reply) }) {
            if let Some(r) = cmd.reply {
                let state = lock(&self.info).state;
                let _ = r.send(Err(Refused::bad(format!(
                    "the session is no longer running ({state:?})"
                ))));
            }
        }
        rx
    }

    /// Sends a control message and waits for its outcome (outside an async runtime).
    pub fn call(&self, op: Op) -> Reply {
        self.send(op)
            .blocking_recv()
            .unwrap_or_else(|_| Err(Refused::bad("the session ended")))
    }

    /// Saves the recording so far as `path`. A running session hands over, from its own thread, the
    /// `hello` with the action log and the state of its recording at the current boundary; the file is
    /// written here, copying the chunks in blocks, while the simulation goes on. A finished session is
    /// saved from here alone.
    ///
    /// # Errors
    /// Fails if the recording cannot be written.
    pub fn save_blocking(&self, path: &Path) -> Result<Value> {
        self.save_blocking_with(path, Map::new())
    }

    /// [`Session::save_blocking`] with more keys in the header of the recording (`description`, protocol §4).
    ///
    /// # Errors
    /// Fails if the recording cannot be written.
    pub fn save_blocking_with(&self, path: &Path, extra: Map<String, Value>) -> Result<Value> {
        let (tx, rx) = mpsc::sync_channel(1);
        let (hello, snapshot) = match self.call(Op::Save(tx)) {
            Ok(_) => match rx.try_recv() {
                Ok(SavePoint { hello, snapshot }) => (hello, snapshot),
                Err(_) => bail!("the session did not hand over its recording"),
            },
            Err(e) if e.starts_with("the session is no longer running") || &*e == "the session ended" => {
                (self.final_hello(), self.hub.snapshot())
            }
            Err(e) => return Err(anyhow!(e.reason)),
        };
        let size = self.hub.save_snapshot(snapshot, path, &hello, extra)?;
        Ok(json!({"bytes": size}))
    }

    fn final_hello(&self) -> Value {
        // the hub keeps the hello with the action log once the session finished
        let bytes = self.hub.hello();
        wire::decode_value(&bytes).unwrap_or(Value::Null)
    }

    /// Stops the simulation thread (and a rebuild), waits for them and removes the recording directory.
    pub fn close(&self) {
        let _ = self.tx.send(Command {
            op: Op::Stop,
            reply: None,
        });
        // a thread that hands the session over adds the next one before it ends
        loop {
            let next = lock(&self.threads).pop();
            match next {
                Some(t) => {
                    let _ = t.join();
                }
                None => break,
            }
        }
        let _ = std::fs::remove_dir_all(self.hub.dir());
    }

    /// Waits until the thread ended or `timeout` passed; returns whether it ended.
    pub fn wait(&self, timeout: Duration) -> bool {
        let began = Instant::now();
        while began.elapsed() < timeout {
            if matches!(lock(&self.info).state, State::Finished | State::Failed) {
                return true;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        false
    }

    /// Waits until no rebuild runs or `timeout` passed; returns whether none runs.
    pub fn wait_rebuild(&self, timeout: Duration) -> bool {
        let began = Instant::now();
        while began.elapsed() < timeout {
            if lock(&self.info).rebuild.is_none() {
                return true;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        false
    }
}

/// The state of a simulation thread that can move to another thread: everything but the worlds.
struct Core {
    hub: Arc<Hub>,
    rx: mpsc::Receiver<Command>,
    info: Arc<Mutex<Info>>,
    pace: Arc<Mutex<PaceStats>>,
    threads: Threads,
    deps: BuildDeps,
    cfg: EngineConfig,
    keep_pace: bool,
    fault_at_q: Option<u64>,
    quantum_ns: i64,
    horizon_ns: i64,
    warmup_ns: i64,
    state: State,
    after_warmup: State,
    speed: f64,
    anchor_wall: Instant,
    anchor_sim: i64,
    last_flush: Instant,
    last_progress: Instant,
    speed_wall: Instant,
    speed_sim: i64,
    achieved: f64,
    stop: bool,
    /// Wall time spent stepping and simulated time stepped (the speed a rebuild can reach).
    step_wall: f64,
    step_sim: i64,
}

impl Core {
    #[allow(clippy::too_many_arguments)]
    fn new(
        engine: &Engine,
        hub: Arc<Hub>,
        rx: mpsc::Receiver<Command>,
        info: Arc<Mutex<Info>>,
        pace: Arc<Mutex<PaceStats>>,
        threads: Threads,
        deps: BuildDeps,
        opts: &Options,
    ) -> Core {
        let now = Instant::now();
        let start = engine.now_ns();
        Core {
            hub,
            rx,
            info,
            pace,
            threads,
            deps,
            cfg: opts.engine.clone(),
            keep_pace: opts.keep_pace_stats,
            fault_at_q: opts.fault_at_q,
            quantum_ns: engine.config().quantum_ns,
            horizon_ns: engine.desc().spec.duration_ns,
            warmup_ns: engine.desc().warmup_ns,
            state: State::WarmingUp,
            after_warmup: if opts.start_paused {
                State::Paused
            } else {
                State::Running
            },
            speed: opts.speed,
            anchor_wall: now,
            anchor_sim: start,
            last_flush: now,
            last_progress: now,
            speed_wall: now,
            speed_sim: start,
            achieved: 0.0,
            stop: false,
            step_wall: 0.0,
            step_sim: 0,
        }
    }

    /// Simulated seconds the session steps per wall second (a rebuild replays about as fast).
    fn step_rate(&self) -> f64 {
        if self.step_wall > 0.5 {
            self.step_sim as f64 / 1e9 / self.step_wall
        } else {
            DEFAULT_REBUILD_RATE
        }
    }
}

/// What a rebuild is for.
#[derive(Debug)]
enum Purpose {
    /// A `respec`; `twin`: the replaced world becomes B.
    Respec { twin: bool },
    /// The first `large_order` of a session without seats, and the boundary it was accepted at (its
    /// `held_ns` when it carries an `at_ns` ahead): applied, or held, after the swap.
    Seat(Value, i64),
    /// A `perp_shock`: its record is the last of the new action log.
    Shock(Value),
}

impl Purpose {
    fn name(&self) -> &'static str {
        match self {
            Purpose::Respec { .. } => "respec",
            Purpose::Seat(..) => "seat",
            Purpose::Shock(_) => "perp_shock",
        }
    }
}

/// What the rebuild thread builds.
struct Plan {
    desc: SessionDesc,
    actions: Vec<Value>,
    twin: Option<Twin>,
    cfg: EngineConfig,
    deps: BuildDeps,
    /// Compare the market trajectory of A' with that of A.
    check_a: bool,
    /// Compare the event-log hash of B' with that of this world of the session (0 = A, 1 = B).
    check_b: Option<usize>,
}

enum ToRebuild {
    /// The session stopped at this boundary: step there and send the digests.
    Goto(i64),
    /// The digests agree: become the simulation thread.
    Takeover(Box<Handover>),
    /// Give up.
    Abort,
}

enum FromRebuild {
    /// Caught up with the boundary the session showed.
    Ready,
    /// The digests at the boundary the session stopped at.
    Digests(Vec<LaneDigest>),
    /// The rebuild failed.
    Failed(String),
}

/// What the old simulation thread hands to the rebuild thread.
struct Handover {
    core: Core,
    pending: Pending,
}

/// What a rebuild leaves to do after the swap.
struct Pending {
    purpose: Purpose,
    reply: Option<oneshot::Sender<Reply>>,
    scheduled: Vec<crate::engine::Held>,
    /// `since_q` of the engine replaced, and whether a `respec` (and which twin) changes it.
    since_q: [u64; 2],
    swap_asked: Instant,
}

/// How fast the rebuild went: simulated time replayed per world until it caught up, and the wall time
/// it took.
struct Speed {
    replayed_ns: i64,
    wall_s: f64,
    worlds: usize,
}

/// A rebuild in progress, as the old simulation thread sees it.
struct Rebuild {
    to: mpsc::Sender<ToRebuild>,
    from: mpsc::Receiver<FromRebuild>,
    visible: Arc<AtomicI64>,
    progress: Arc<AtomicU64>,
    cancel: Arc<AtomicBool>,
    /// The session must not pass this boundary (the instant of a pending shock).
    hold_ns: Option<i64>,
    /// The session stopped and waits for the digests.
    frozen: bool,
    purpose: Option<Purpose>,
    reply: Option<oneshot::Sender<Reply>>,
    check_a: bool,
    check_b: Option<usize>,
    swap_asked: Option<Instant>,
}

/// What the public state says of the world of a session: its specification with the action log so far, the
/// injections of that log and the number of feeds.
fn world_info(i: &mut Info, e: &Engine) {
    let session = &e.hello()["session"];
    let mut spec = session["spec"].clone();
    let actions = e.actions();
    // the log only grows (a swap keeps it), so its structured form is redone only when it changes
    let last = i.spec["actions"].as_array().and_then(|a| a.last());
    if i.injections.len() != actions.len() || last != actions.last() {
        let lot_size = session["feeds"][0]["lot_size"].as_f64();
        i.injections = actions
            .iter()
            .map(|r| crate::library::injection_of(r, lot_size))
            .collect();
    }
    if spec.is_object() {
        spec["actions"] = Value::Array(actions.to_vec());
    }
    i.spec = spec;
    i.feeds = 1 + usize::from(e.twin().is_some());
}

/// The simulation thread.
struct Runner {
    core: Core,
    engine: Option<Engine>,
    rebuild: Option<Rebuild>,
    /// The boundary events are stamped with when there is no world (finished, or a takeover failed).
    last_ns: i64,
}

impl Runner {
    fn new(core: Core, engine: Engine) -> Runner {
        let r = Runner {
            core,
            last_ns: engine.now_ns(),
            engine: Some(engine),
            rebuild: None,
        };
        r.sync_info();
        r
    }

    fn now_ns(&self) -> i64 {
        self.engine.as_ref().map_or(self.last_ns, Engine::now_ns)
    }

    fn publish_frame(&mut self, mut f: Frame) {
        let c = &mut self.core;
        if c.state == State::Running && c.speed > 0.0 {
            let end_ns = ((f.q0 + u64::from(f.n)) as i64 * c.quantum_ns).min(c.horizon_ns);
            let lag = lag_ms(c, end_ns);
            // the wall-clock instant the end of the frame was due: now, minus how late it is
            let now_ms = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_or(0.0, |d| d.as_secs_f64() * 1e3);
            f.due_ms = Some((now_ms - lag).round());
            if c.keep_pace {
                let mut p = lock(&c.pace);
                p.lags_ms.push(lag);
                p.quanta.push(f.n);
            }
        }
        match wire::encode_frame(&f) {
            Ok(bytes) => {
                let env = f.envelope();
                c.hub.publish(Msg {
                    bytes: Bytes::from(bytes),
                    env,
                });
                c.last_flush = Instant::now();
            }
            Err(e) => self.fail(format!("{e:#}")),
        }
    }

    fn publish_event(&mut self, kind: &str, fields: Map<String, Value>) {
        // frames before an event, so that the stream stays in time order
        self.flush();
        let ts = self.now_ns();
        if let Ok(bytes) = wire::encode_value(&wire::event(ts, kind, fields)) {
            self.core.hub.publish(Msg {
                bytes: Bytes::from(bytes),
                env: Envelope::Event,
            });
        }
    }

    fn publish_hello(&mut self) {
        self.flush();
        let Some(e) = &self.engine else { return };
        let h = e.hello().clone();
        let q = e.next_q();
        if let Ok(b) = wire::encode_value(&h) {
            self.core.hub.publish_hello(h, Bytes::from(b), q);
        }
        self.sync_info();
    }

    fn status(&mut self, extra: Option<(&str, Value)>) {
        let mut m = Map::new();
        // protocol §2.3: a failed session reports its `error` event and no status of its own
        let name = match self.core.state {
            State::Building | State::WarmingUp => "warming",
            State::Running => "running",
            State::Paused => "paused",
            State::Finished => "finished",
            State::Failed => {
                self.sync_info();
                return;
            }
        };
        m.insert("state".into(), Value::from(name));
        // the pacing factor, for the transport controls (protocol §2.3)
        m.insert("speed".into(), Value::from(self.core.speed));
        if let Some((k, v)) = extra {
            m.insert(k.into(), v);
        }
        self.publish_event("status", m);
        self.sync_info();
    }

    fn rebuild_status(&mut self) {
        let Some(r) = &self.rebuild else { return };
        let p = f64::from_bits(r.progress.load(Ordering::Relaxed));
        let mut m = Map::new();
        m.insert("state".into(), Value::from("materialising"));
        m.insert("progress".into(), Value::from(p));
        m.insert("speed".into(), Value::from(self.core.speed));
        self.publish_event("status", m);
        self.sync_info();
    }

    fn sync_info(&self) {
        let mut i = lock(&self.core.info);
        i.state = self.core.state;
        i.now_ns = self.now_ns();
        i.speed = self.core.speed;
        i.achieved_speed = self.core.achieved;
        i.rebuild = self
            .rebuild
            .as_ref()
            .map(|r| f64::from_bits(r.progress.load(Ordering::Relaxed)));
        if let Some(e) = &self.engine {
            world_info(&mut i, e);
        }
    }

    fn fail(&mut self, message: String) {
        self.abort_rebuild();
        self.core.state = State::Failed;
        // the quanta completed before the failure still go out (a panic inside the simulation leaves the
        // framer at the last whole quantum)
        let frames = self
            .engine
            .as_mut()
            .and_then(|e| catch_unwind(AssertUnwindSafe(|| e.flush())).ok())
            .unwrap_or_default();
        for f in frames {
            self.publish_frame(f);
        }
        if let Some(e) = self.engine.take() {
            self.last_ns = e.now_ns();
            // a world that panicked may panic again on drop
            let _ = catch_unwind(AssertUnwindSafe(move || drop(e)));
        }
        let mut m = Map::new();
        m.insert("message".into(), Value::from(message.clone()));
        self.publish_event("error", m);
        lock(&self.core.info).error = Some(message);
        self.status(None);
        self.core.hub.finish();
    }

    /// Whether the session may simulate the quantum that ends at `next_end` (a rebuild holds it). While a
    /// rebuild runs, the session stops at the boundary where a held action falls due: the action is
    /// applied there, after the swap, by the world that stays (protocol §3.1).
    fn may_step(&self, next_end: i64) -> bool {
        let Some(r) = &self.rebuild else { return true };
        let fast = self.core.state == State::WarmingUp || self.core.speed == 0.0;
        let due = self.engine.as_ref().is_some_and(Engine::has_due);
        !r.frozen && !fast && !due && r.hold_ns.is_none_or(|h| next_end <= h) && next_end < self.core.horizon_ns
    }

    /// Applies the actions held for the current boundary and publishes their `action` events.
    fn apply_scheduled(&mut self) {
        let Some(engine) = self.engine.as_mut() else { return };
        let q = engine.next_q();
        let done = engine.apply_scheduled();
        if done.is_empty() {
            return;
        }
        let mut hello_changed = false;
        for out in done {
            let fields = match out {
                Ok(record) => {
                    hello_changed = true;
                    crate::engine::action_fields(record, q, None)
                }
                Err((action, e)) => {
                    let r = Refused::of(&e);
                    refused_fields(json!({ "action": action }), q, &r)
                }
            };
            self.publish_event("action", fields);
        }
        if hello_changed && self.engine.as_mut().is_some_and(Engine::refresh_hello) {
            self.publish_hello();
        }
    }

    /// Runs one engine step under `catch_unwind`; publishes the frames that closed.
    fn step(&mut self) -> bool {
        self.apply_scheduled();
        let Some(engine) = self.engine.as_mut() else {
            return false;
        };
        if self.core.hub.take_key_request() {
            engine.request_key();
        }
        let began = Instant::now();
        let t0 = engine.now_ns();
        match catch_unwind(AssertUnwindSafe(|| engine.step())) {
            Ok(Ok(frames)) => {
                self.core.step_wall += began.elapsed().as_secs_f64();
                self.core.step_sim += engine.now_ns() - t0;
                if let Some(r) = &self.rebuild {
                    r.visible.store(engine.now_ns(), Ordering::Relaxed);
                }
                for f in frames {
                    self.publish_frame(f);
                }
                true
            }
            Ok(Err(e)) => {
                self.fail(format!("{e:#}"));
                false
            }
            Err(p) => {
                self.fail(format!("the simulation panicked: {}", panic_text(&*p)));
                false
            }
        }
    }

    fn flush(&mut self) {
        let frames = self.engine.as_mut().map(Engine::flush).unwrap_or_default();
        for f in frames {
            self.publish_frame(f);
        }
    }

    fn reanchor(&mut self) {
        let now = self.now_ns();
        let c = &mut self.core;
        c.anchor_wall = Instant::now();
        c.anchor_sim = now;
        c.speed_wall = c.anchor_wall;
        c.speed_sim = now;
    }

    fn finish(&mut self) {
        self.flush();
        let fields = self.engine.as_ref().map(Engine::verify_fields);
        match fields {
            Some(Ok(f)) => {
                lock(&self.core.info).verify = Some(Value::Object(f.clone()));
                self.publish_event("verify", f);
            }
            Some(Err(e)) => return self.fail(format!("{e:#}")),
            None => {}
        }
        self.core.state = State::Finished;
        self.status(None);
        // the hello of the recording carries the action log
        if let Some(e) = &self.engine {
            let h = e.hello_with_actions();
            if let Ok(b) = wire::encode_value(&h) {
                self.core.hub.set_hello(h, Bytes::from(b));
            }
        }
        self.core.hub.finish();
        self.last_ns = self.now_ns();
        self.engine = None;
    }

    /// Applies a control message under `catch_unwind`: a panic ends the session as one in a step does.
    fn handle(&mut self, cmd: Command) {
        let Command { op, reply } = cmd;
        let mut reply = reply;
        let out = match catch_unwind(AssertUnwindSafe(|| self.apply(op, &mut reply))) {
            Ok(out) => out,
            Err(p) => {
                let message = format!("a control message panicked: {}", panic_text(&*p));
                if self.core.state != State::Failed {
                    self.fail(message.clone());
                }
                Some(Err(Refused::bad(message)))
            }
        };
        // `None`: the answer comes later (after a rebuild), through the sender kept
        if let (Some(out), Some(r)) = (out, reply) {
            let _ = r.send(out);
        }
    }

    fn apply(&mut self, op: Op, reply: &mut Option<oneshot::Sender<Reply>>) -> Option<Reply> {
        let live = matches!(self.core.state, State::WarmingUp | State::Running | State::Paused);
        Some(match op {
            Op::Stop => {
                self.core.stop = true;
                Ok(Value::Null)
            }
            Op::Save(out) => {
                let hello = match &self.engine {
                    Some(e) => e.hello_with_actions(),
                    None => match wire::decode_value(&self.core.hub.hello()) {
                        Ok(h) => h,
                        Err(e) => return Some(Err(Refused::bad(format!("{e:#}")))),
                    },
                };
                self.flush();
                let snapshot = self.core.hub.snapshot();
                out.try_send(SavePoint { hello, snapshot })
                    .map_err(|_| Refused::bad("the save was given up"))
                    .map(|()| Value::Null)
            }
            Op::Book => match &self.engine {
                Some(e) => e.book_snapshot().map_err(|e| Refused::of(&e)),
                None => Err(Refused::bad("the session has no world")),
            },
            Op::Seek(_) => Err(Refused::bad("only a comparison session can jump to an instant")),
            _ if !live => Err(Refused::bad(
                format!("the session is {:?}", self.core.state).to_lowercase(),
            )),
            Op::Play => {
                if self.core.state == State::WarmingUp {
                    self.core.after_warmup = State::Running;
                } else if self.core.state == State::Paused {
                    self.core.state = State::Running;
                    self.reanchor();
                    self.status(None);
                }
                Ok(Value::Null)
            }
            Op::Pause => {
                if self.core.state == State::WarmingUp {
                    self.core.after_warmup = State::Paused;
                } else if self.core.state == State::Running {
                    self.core.state = State::Paused;
                    self.status(None);
                }
                Ok(Value::Null)
            }
            Op::Speed(x) => {
                if !(x.is_finite() && (x == 0.0 || (x > 0.0 && x <= MAX_SPEED))) {
                    return Some(Err(Refused::out_of_range(
                        "x",
                        json!(0),
                        json!(MAX_SPEED),
                        format!("speed must be 0 (as fast as possible) or in (0, {MAX_SPEED}]"),
                    )));
                }
                self.core.speed = x;
                if self.core.state == State::Running {
                    self.flush();
                    self.reanchor();
                }
                self.status(None);
                Ok(Value::Null)
            }
            Op::Step(n) => {
                if self.core.state != State::Paused {
                    return Some(Err(Refused::bad("step needs a paused session")));
                }
                if n == 0 || n > MAX_STEP {
                    return Some(Err(Refused::out_of_range(
                        "quanta",
                        json!(1),
                        json!(MAX_STEP),
                        format!("step takes 1 to {MAX_STEP} quanta"),
                    )));
                }
                for _ in 0..n {
                    let Some(e) = self.engine.as_ref() else { break };
                    if e.finished() || !self.may_step(e.next_end_ns()) || !self.step() {
                        break;
                    }
                }
                self.flush();
                if self.rebuild.is_none() && self.engine.as_ref().is_some_and(Engine::finished) {
                    self.finish();
                } else {
                    self.sync_info();
                }
                Ok(json!({"now_ns": self.now_ns()}))
            }
            _ if self.rebuild.is_some() => Err(busy()),
            Op::Inject(action) => return self.inject(action, reply),
            Op::Fork(on) => self.fork(on),
            Op::Respec {
                overrides,
                seats,
                seed,
                twin,
            } => return self.respec(overrides, seats, seed, twin, reply),
            Op::Unschedule { at_ns, kind } => match self.engine.as_mut() {
                None => Err(Refused::bad("the session has no world")),
                Some(e) => e
                    .unschedule(at_ns, &kind)
                    .map(|n| json!({"withdrawn": n}))
                    .map_err(|e| Refused::of(&e)),
            },
        })
    }

    fn inject(&mut self, action: Value, reply: &mut Option<oneshot::Sender<Reply>>) -> Option<Reply> {
        let Some(engine) = self.engine.as_mut() else {
            return Some(Err(Refused::bad("the session has no world")));
        };
        let q = engine.next_q();
        let kind = action.get("kind").and_then(Value::as_str).unwrap_or("");
        if kind == "perp_shock" {
            let earliest = self.earliest_shock_ns();
            let engine = self.engine.as_ref().expect("checked");
            let record = match engine.shock_record(&action, earliest) {
                Ok(r) => r,
                Err(e) => return Some(self.refuse_action(action, q, Refused::of(&e))),
            };
            let at = record["at_ns"].as_i64().unwrap_or(earliest);
            let mut actions = engine.actions().to_vec();
            actions.push(record.clone());
            let plan = Plan {
                desc: engine.desc().clone(),
                actions,
                twin: engine.twin().cloned(),
                cfg: self.core.cfg.clone(),
                deps: self.core.deps.clone(),
                check_a: true,
                check_b: engine.twin().map(|_| 1),
            };
            return self.start_rebuild(plan, Purpose::Shock(record), Some(at), reply);
        }
        if engine.needs_seat(&action) {
            if let Err(e) = engine.check_crossing(&action) {
                return Some(self.refuse_action(action, q, Refused::of(&e)));
            }
            let engine = self.engine.as_ref().expect("checked");
            let desc = engine.desc();
            let values = current_values(desc);
            let new = match desc.derive(&values, 1, desc.probes) {
                Ok(d) => d,
                Err(e) => return Some(self.refuse_action(action, q, Refused::of(&e))),
            };
            let plan = Plan {
                desc: new,
                actions: engine.actions().to_vec(),
                twin: engine.twin().cloned(),
                cfg: self.core.cfg.clone(),
                deps: self.core.deps.clone(),
                check_a: true,
                check_b: engine.twin().map(|_| 1),
            };
            // an order for later stops the session at its instant, as a shock does: the rebuild must swap
            // by then, so that the order is applied at the first boundary at or after it (protocol §3)
            let now = engine.now_ns();
            let at = action.get("at_ns").and_then(Value::as_i64).filter(|&t| t > now);
            return self.start_rebuild(plan, Purpose::Seat(action, now), at, reply);
        }
        let outcome = engine.inject(&action);
        Some(match outcome {
            Ok(record) => {
                if record.get("scheduled").is_none() {
                    self.publish_event("action", crate::engine::action_fields(record.clone(), q, None));
                    if self.engine.as_mut().is_some_and(Engine::refresh_hello) {
                        self.publish_hello();
                    }
                }
                Ok(record)
            }
            Err(e) => self.refuse_action(action, q, Refused::of(&e)),
        })
    }

    /// Publishes the `action` event of a refused action and returns the refusal.
    fn refuse_action(&mut self, action: Value, q: u64, r: Refused) -> Reply {
        self.publish_event("action", refused_fields(json!({ "action": action }), q, &r));
        Err(r)
    }

    fn fork(&mut self, on: bool) -> Reply {
        let Some(engine) = self.engine.as_mut() else {
            return Err(Refused::bad("the session has no world"));
        };
        let changed = if on {
            if engine.twin().is_some() {
                false
            } else {
                engine.fork_twin().map_err(|e| Refused::of(&e))?;
                true
            }
        } else {
            engine.drop_twin()
        };
        if changed {
            self.publish_hello();
        }
        Ok(json!({"feeds": 1 + usize::from(on)}))
    }

    fn respec(
        &mut self,
        overrides: Option<Map<String, Value>>,
        seats: Option<usize>,
        seed: Option<u64>,
        twin: bool,
        reply: &mut Option<oneshot::Sender<Reply>>,
    ) -> Option<Reply> {
        let Some(engine) = self.engine.as_ref() else {
            return Some(Err(Refused::bad("the session has no world")));
        };
        let desc = engine.desc();
        let mut values = match &overrides {
            None => current_values(desc),
            Some(raw) => {
                let checked = params::check_overrides(desc.model, &desc.defaults, raw);
                if !checked.errors.is_empty() {
                    return Some(Err(Refused::new(
                        code::INVALID_OVERRIDES,
                        format!("invalid overrides: {}", checked.errors_text()),
                        Some(json!({"errors": checked.errors_json()})),
                    )));
                }
                let mut v = checked.values;
                // the seed is kept unless it is named
                if !raw.contains_key("seed") && desc.seed() != desc.base.seed {
                    v.insert("seed".into(), desc.seed() as f64);
                }
                v
            }
        };
        if let Some(seed) = seed {
            if seed > u64::from(u32::MAX) {
                return Some(Err(Refused::out_of_range(
                    "seed",
                    json!(0),
                    json!(u32::MAX),
                    format!("the seed must be between 0 and {}", u32::MAX),
                )));
            }
            values.insert("seed".into(), seed as f64);
        }
        let n_seats = seats.unwrap_or(desc.n_seats());
        if n_seats > crate::settings::MAX_SEATS {
            return Some(Err(Refused::out_of_range(
                "seats",
                json!(0),
                json!(crate::settings::MAX_SEATS),
                format!("at most {} seats", crate::settings::MAX_SEATS),
            )));
        }
        let new = match desc.derive(&values, n_seats, desc.probes) {
            Ok(d) => d,
            Err(e) => return Some(Err(Refused::of(&e))),
        };
        let (new_twin, check_b) = if twin {
            (
                Some(Twin {
                    desc: desc.clone(),
                    prefix: engine.actions().len(),
                }),
                Some(0),
            )
        } else {
            (engine.twin().cloned(), engine.twin().map(|_| 1))
        };
        let plan = Plan {
            desc: new,
            actions: engine.actions().to_vec(),
            twin: new_twin,
            cfg: self.core.cfg.clone(),
            deps: self.core.deps.clone(),
            check_a: false,
            check_b,
        };
        self.start_rebuild(plan, Purpose::Respec { twin }, None, reply)
    }

    /// The first instant a shock can take if accepted now: the rebuild must catch up with the session
    /// before it, at the speed the session steps (with a margin), and the session must not be held.
    fn earliest_shock_ns(&self) -> i64 {
        let Some(e) = &self.engine else { return 0 };
        let now = e.now_ns();
        let q = self.core.quantum_ns;
        let paced = self.core.state == State::Running && self.core.speed > 0.0;
        if !paced {
            // paused: the session waits at its boundary; warming or at full speed it is held there
            return now;
        }
        let rate = self.core.step_rate();
        let pace = self.core.speed;
        let wall_s = now as f64 / 1e9 / (rate - pace).max(0.2 * rate);
        let t = now as f64 + pace * wall_s * 1e9 * 1.25 + SECOND_NS as f64;
        let t = t.ceil() as i64;
        // on the quantum grid
        ((t + q - 1) / q) * q
    }

    fn start_rebuild(
        &mut self,
        plan: Plan,
        purpose: Purpose,
        hold_ns: Option<i64>,
        reply: &mut Option<oneshot::Sender<Reply>>,
    ) -> Option<Reply> {
        let now = self.now_ns();
        let visible = Arc::new(AtomicI64::new(now));
        let progress = Arc::new(AtomicU64::new(0f64.to_bits()));
        let cancel = Arc::new(AtomicBool::new(false));
        let (to_tx, to_rx) = mpsc::channel::<ToRebuild>();
        let (from_tx, from_rx) = mpsc::channel::<FromRebuild>();
        let (check_a, check_b) = (plan.check_a, plan.check_b);
        let (v2, p2, c2, threads) = (
            visible.clone(),
            progress.clone(),
            cancel.clone(),
            self.core.threads.clone(),
        );
        let id = self.engine.as_ref().map_or_else(String::new, |e| e.desc().id.clone());
        let fault = self.core.fault_at_q;
        let spawned = std::thread::Builder::new()
            .name(format!("rebuild-{id}"))
            .spawn(move || rebuild_main(plan, fault, v2, p2, c2, to_rx, from_tx));
        let handle = match spawned {
            Ok(h) => h,
            Err(e) => return Some(Err(Refused::bad(format!("spawning the rebuild thread: {e}")))),
        };
        lock(&threads).push(handle);
        self.rebuild = Some(Rebuild {
            to: to_tx,
            from: from_rx,
            visible,
            progress,
            cancel,
            hold_ns,
            frozen: false,
            purpose: Some(purpose),
            reply: reply.take(),
            check_a,
            check_b,
            swap_asked: None,
        });
        self.core.last_progress = Instant::now();
        self.rebuild_status();
        None
    }

    fn abort_rebuild(&mut self) {
        if let Some(r) = self.rebuild.take() {
            r.cancel.store(true, Ordering::Relaxed);
            let _ = r.to.send(ToRebuild::Abort);
        }
    }

    /// The rebuild failed or diverged: drop it and answer.
    fn rebuild_failed(&mut self, message: String) {
        let Some(mut r) = self.rebuild.take() else { return };
        r.cancel.store(true, Ordering::Relaxed);
        let _ = r.to.send(ToRebuild::Abort);
        self.refuse_purpose(r.purpose.take(), r.reply.take(), message);
    }

    /// Answers the action or `respec` a rebuild was for with a refusal (its `action` event too) and lets
    /// the session go on with the world it has.
    fn refuse_purpose(&mut self, purpose: Option<Purpose>, reply: Option<oneshot::Sender<Reply>>, message: String) {
        let refusal = Refused::bad(message);
        let q = self.engine.as_ref().map_or(0, Engine::next_q);
        let out = match purpose {
            Some(Purpose::Seat(action, _)) => self.refuse_action(action, q, refusal),
            Some(Purpose::Shock(record)) => self.refuse_action(record["action"].clone(), q, refusal),
            _ => Err(refusal),
        };
        if let Some(tx) = reply {
            let _ = tx.send(out);
        }
        self.reanchor();
        self.status(None);
    }

    /// Looks at the rebuild; returns what the handover needs once the digests agree.
    fn poll_rebuild(&mut self) -> Option<(Rebuild, Pending)> {
        let msg = match self.rebuild.as_ref()?.from.try_recv() {
            Ok(m) => m,
            Err(mpsc::TryRecvError::Empty) => {
                if self.core.last_progress.elapsed() >= PROGRESS_EVERY {
                    self.core.last_progress = Instant::now();
                    self.rebuild_status();
                }
                return None;
            }
            Err(mpsc::TryRecvError::Disconnected) => {
                self.rebuild_failed("the rebuild thread ended".into());
                return None;
            }
        };
        match msg {
            FromRebuild::Failed(m) => {
                self.rebuild_failed(format!("the rebuild failed: {m}"));
                None
            }
            FromRebuild::Ready => {
                self.flush();
                let now = self.now_ns();
                let r = self.rebuild.as_mut().expect("checked");
                r.frozen = true;
                r.swap_asked = Some(Instant::now());
                let _ = r.to.send(ToRebuild::Goto(now));
                None
            }
            FromRebuild::Digests(theirs) => {
                let ours = match self.engine.as_ref().map(Engine::digests) {
                    Some(Ok(d)) => d,
                    Some(Err(e)) => {
                        self.rebuild_failed(format!("{e:#}"));
                        return None;
                    }
                    None => {
                        self.rebuild_failed("the session has no world".into());
                        return None;
                    }
                };
                let r = self.rebuild.as_ref().expect("checked");
                let mut why = None;
                if r.check_a && theirs[0].trajectory != ours[0].trajectory {
                    why = Some("the market trajectory of the rebuilt world differs from the session's".to_string());
                }
                if let Some(i) = r.check_b {
                    let (b, o) = (&theirs[1], &ours[i]);
                    if b.log_hash != o.log_hash || b.events != o.events {
                        why = Some(format!(
                            "the replayed twin differs from the world it replaces (event-log hash {} against {})",
                            b.log_hash, o.log_hash
                        ));
                    }
                }
                if let Some(w) = why {
                    self.rebuild_failed(w);
                    return None;
                }
                let mut r = self.rebuild.take().expect("checked");
                let scheduled = self.engine.as_ref().map(|e| e.scheduled().to_vec()).unwrap_or_default();
                let since_q = self.engine.as_ref().map_or([0; 2], Engine::since_q);
                let pending = Pending {
                    purpose: r.purpose.take().unwrap_or(Purpose::Respec { twin: false }),
                    reply: r.reply.take(),
                    scheduled,
                    since_q,
                    swap_asked: r.swap_asked.unwrap_or_else(Instant::now),
                };
                Some((r, pending))
            }
        }
    }

    fn run(mut self) {
        // a session without warm-up is paused or running before its first control message is read
        if self.core.state == State::WarmingUp {
            self.warm_round();
        }
        loop {
            let Some((r, pending)) = self.run_until_handover() else {
                self.abort_rebuild();
                if self.engine.is_some() {
                    self.flush();
                    self.core.hub.finish();
                }
                self.engine = None;
                return;
            };
            // the worlds of this thread stay here; the rest goes to the rebuild thread
            let Runner {
                core, engine, last_ns, ..
            } = self;
            match r.to.send(ToRebuild::Takeover(Box::new(Handover { core, pending }))) {
                Ok(()) => {
                    if let Some(e) = engine {
                        let _ = catch_unwind(AssertUnwindSafe(move || drop(e)));
                    }
                    return;
                }
                Err(mpsc::SendError(msg)) => {
                    // the rebuild thread is gone: this thread keeps the session and its world
                    let ToRebuild::Takeover(h) = msg else {
                        unreachable!("the message sent was a takeover")
                    };
                    let Handover { core, pending } = *h;
                    self = Runner {
                        core,
                        engine,
                        rebuild: None,
                        last_ns,
                    };
                    self.refuse_purpose(
                        Some(pending.purpose),
                        pending.reply,
                        "the rebuild thread ended before the swap".into(),
                    );
                }
            }
        }
    }

    /// The loop of the simulation thread, until the session stops (`None`) or a rebuild is ready to
    /// take it over.
    fn run_until_handover(&mut self) -> Option<(Rebuild, Pending)> {
        loop {
            if self.core.stop {
                return None;
            }
            // control messages: wait while nothing runs
            let idle = matches!(self.core.state, State::Paused | State::Finished | State::Failed);
            let wait = if self.rebuild.is_some() {
                Some(REBUILD_POLL)
            } else if idle {
                Some(Duration::from_millis(200))
            } else if self.core.state == State::Running && self.core.speed > 0.0 {
                self.time_to_next_quantum()
            } else {
                None
            };
            match wait {
                Some(w) if !w.is_zero() => match self.core.rx.recv_timeout(w) {
                    Ok(cmd) => self.handle(cmd),
                    Err(RecvTimeoutError::Timeout) => {}
                    Err(RecvTimeoutError::Disconnected) => return None,
                },
                _ => {}
            }
            loop {
                match self.core.rx.try_recv() {
                    Ok(cmd) => self.handle(cmd),
                    Err(mpsc::TryRecvError::Empty) => break,
                    Err(mpsc::TryRecvError::Disconnected) => {
                        self.core.stop = true;
                        break;
                    }
                }
            }
            if self.core.stop {
                return None;
            }
            if self.rebuild.is_some() {
                if let Some(h) = self.poll_rebuild() {
                    return Some(h);
                }
            }
            match self.core.state {
                State::WarmingUp => self.warm_round(),
                State::Running => self.run_round(),
                _ => {}
            }
        }
    }

    fn time_to_next_quantum(&self) -> Option<Duration> {
        let e = self.engine.as_ref()?;
        let c = &self.core;
        let due = (e.next_end_ns() - c.anchor_sim) as f64 / c.speed / 1e9;
        let left = due - c.anchor_wall.elapsed().as_secs_f64();
        (left > 0.0).then(|| Duration::from_secs_f64(left.min(0.2)))
    }

    fn warm_round(&mut self) {
        let began = Instant::now();
        while began.elapsed() < ROUND_BUDGET {
            let Some(e) = self.engine.as_ref() else { return };
            if e.finished() {
                if self.rebuild.is_none() {
                    self.finish();
                }
                return;
            }
            if e.now_ns() >= self.core.warmup_ns {
                self.flush();
                self.core.state = self.core.after_warmup;
                self.reanchor();
                self.status(Some(("progress", Value::from(1.0))));
                return;
            }
            if !self.may_step(e.next_end_ns()) || !self.step() {
                return;
            }
        }
        if self.rebuild.is_none() && self.core.last_progress.elapsed() >= PROGRESS_EVERY {
            self.core.last_progress = Instant::now();
            let p = self.now_ns() as f64 / self.core.warmup_ns.max(1) as f64;
            self.status(Some(("progress", Value::from(p.min(1.0)))));
        }
    }

    fn run_round(&mut self) {
        let began = Instant::now();
        let max = self.core.speed == 0.0;
        loop {
            let Some(e) = self.engine.as_ref() else { return };
            if e.finished() {
                if self.rebuild.is_none() {
                    self.finish();
                }
                return;
            }
            let next_end = e.next_end_ns();
            if !self.may_step(next_end) {
                // held by a rebuild: the wall clock goes on without the session
                self.reanchor();
                break;
            }
            if !max {
                let c = &self.core;
                let target = c.anchor_sim as f64 + c.anchor_wall.elapsed().as_secs_f64() * 1e9 * c.speed;
                if (next_end as f64) > target {
                    break;
                }
            }
            if began.elapsed() >= ROUND_BUDGET {
                break;
            }
            let lag = if max {
                0.0
            } else {
                lag_ms(&self.core, next_end).max(0.0)
            };
            let achieved = self.core.achieved;
            if let Some(e) = self.engine.as_mut() {
                e.set_perf(achieved, lag);
            }
            if !self.step() {
                return;
            }
            if self.core.last_flush.elapsed() >= FLUSH_EVERY {
                self.flush();
            }
            self.update_achieved();
        }
        // caught up with the wall clock (or out of budget): what is open goes out now
        if !max || self.core.last_flush.elapsed() >= FLUSH_EVERY {
            self.flush();
        }
        self.sync_info();
    }

    fn update_achieved(&mut self) {
        let now = self.now_ns();
        let c = &mut self.core;
        let dt = c.speed_wall.elapsed().as_secs_f64();
        if dt >= 1.0 {
            c.achieved = (now - c.speed_sim) as f64 / SECOND_NS as f64 / dt;
            c.speed_wall = Instant::now();
            c.speed_sim = now;
        }
    }

    /// The first moments of the new simulation thread: `swap`, the new `hello`, the action that asked
    /// for the rebuild, a key frame.
    fn after_swap(&mut self, p: Pending, speed: &Speed, began: Instant) {
        let Pending {
            purpose,
            reply,
            swap_asked,
            ..
        } = p;
        let worlds = speed.worlds;
        let figures = json!({
            "kind": purpose.name(), "to_swap_s": began.elapsed().as_secs_f64(),
            "replayed_s": speed.replayed_ns as f64 / 1e9, "chase_wall_s": speed.wall_s,
            "rate": speed.replayed_ns as f64 / 1e9 / speed.wall_s.max(1e-9), "worlds": worlds,
            "swap_wait_s": swap_asked.elapsed().as_secs_f64(),
        });
        lock(&self.core.info).last_rebuild = Some(figures);
        let mut m = Map::new();
        m.insert("feed".into(), Value::from(0));
        m.insert("reason".into(), Value::from(purpose.name()));
        self.publish_event("swap", m);
        if worlds > 1 {
            let mut m = Map::new();
            m.insert("feed".into(), Value::from(1));
            m.insert("reason".into(), Value::from(purpose.name()));
            self.publish_event("swap", m);
        }
        self.publish_hello();
        let q = self.engine.as_ref().map_or(0, Engine::next_q);
        let out = match purpose {
            Purpose::Respec { .. } => Ok(json!({"swapped": true})),
            Purpose::Shock(record) => {
                self.publish_event("action", crate::engine::action_fields(record.clone(), q, None));
                Ok(record)
            }
            Purpose::Seat(action, accepted) => {
                let held = action
                    .get("at_ns")
                    .and_then(Value::as_i64)
                    .is_some_and(|t| t > accepted)
                    .then_some(accepted);
                match self.engine.as_mut().map(|e| e.inject_since(&action, held)) {
                    Some(Ok(record)) => {
                        if record.get("scheduled").is_none() {
                            self.publish_event("action", crate::engine::action_fields(record.clone(), q, None));
                        }
                        Ok(record)
                    }
                    Some(Err(e)) => self.refuse_action(action, q, Refused::of(&e)),
                    None => Err(Refused::bad("the session has no world")),
                }
            }
        };
        self.reanchor();
        // a paused session shows the new world at once: one quantum, with key frames
        if self.core.state == State::Paused && self.engine.as_ref().is_some_and(|e| !e.finished()) {
            self.step();
            self.flush();
        }
        self.status(None);
        if let Some(r) = reply {
            let _ = r.send(out);
        }
    }
}

/// The parameters of a description as `respec` and `derive` take them (the seed when it is not the
/// preset's).
fn current_values(desc: &SessionDesc) -> std::collections::BTreeMap<String, f64> {
    let mut v = desc.overrides.clone();
    if desc.seed() != desc.base.seed {
        v.insert("seed".into(), desc.seed() as f64);
    }
    v
}

/// Fields of the `action` event of a refusal.
fn refused_fields(record: Value, q: u64, r: &Refused) -> Map<String, Value> {
    let mut m = crate::engine::action_fields(record, q, Some(&r.reason));
    m.insert("code".into(), Value::from(r.code));
    if let Some(d) = &r.data {
        m.insert("data".into(), d.clone());
    }
    m
}

/// Wall milliseconds from the instant sim time `t_ns` was due to now (negative: early).
fn lag_ms(c: &Core, t_ns: i64) -> f64 {
    let due = (t_ns - c.anchor_sim) as f64 / c.speed / 1e6;
    c.anchor_wall.elapsed().as_secs_f64() * 1e3 - due
}

/// What a rebuild has when the session hands itself over: every world replayed to the boundary of the
/// swap (with its log and how much of it was applied), that boundary, the session, how fast it went.
type Replayed = (Vec<(Lane, Vec<Value>, usize)>, i64, Box<Handover>, Speed);

/// The rebuild thread: builds and replays the worlds of `plan`, chases the boundary the session shows,
/// steps to the one it stops at, and, given the session's state, becomes its simulation thread. Once it
/// holds the session, a failure to take it over (the worlds cannot be assembled at the boundary, or a
/// panic) ends the session with an `error` event, as a failure of the simulation does.
fn rebuild_main(
    plan: Plan,
    fault_at_q: Option<u64>,
    visible: Arc<AtomicI64>,
    progress: Arc<AtomicU64>,
    cancel: Arc<AtomicBool>,
    rx: mpsc::Receiver<ToRebuild>,
    tx: mpsc::Sender<FromRebuild>,
) {
    let began = Instant::now();
    let Plan {
        desc,
        actions,
        twin,
        cfg,
        deps,
        ..
    } = plan;
    let replayed = catch_unwind(AssertUnwindSafe(|| -> Result<Option<Replayed>> {
        let mut lanes = vec![(
            Lane::build(&crate::engine::lane_spec(&desc, &actions)?, 0, &deps, &cfg)?,
            actions.clone(),
            0usize,
        )];
        if let Some(t) = &twin {
            let prefix = actions[..t.prefix.min(actions.len())].to_vec();
            lanes.push((
                Lane::build(&crate::engine::lane_spec(&t.desc, &prefix)?, 1, &deps, &cfg)?,
                prefix,
                0usize,
            ));
        }
        // tests: a replay that has to simulate the quantum of the fault fails before the swap
        if let Some(q) = fault_at_q {
            if (q as i64) * cfg.quantum_ns < visible.load(Ordering::Relaxed) {
                bail!("fault injected in the replay, quantum {q}");
            }
        }
        // chase the session
        loop {
            let target = visible.load(Ordering::Relaxed);
            let at = lanes[0].0.now_ns();
            if at >= target {
                break;
            }
            let to = (at + CHASE_SLICE_NS).min(target);
            for (lane, records, next) in &mut lanes {
                lane.replay_to(records, next, to, Some(&cancel))?;
            }
            progress.store(
                (lanes[0].0.now_ns() as f64 / visible.load(Ordering::Relaxed).max(1) as f64)
                    .min(1.0)
                    .to_bits(),
                Ordering::Relaxed,
            );
        }
        let speed = Speed {
            replayed_ns: lanes[0].0.now_ns(),
            wall_s: began.elapsed().as_secs_f64(),
            worlds: lanes.len(),
        };
        let _ = tx.send(FromRebuild::Ready);
        let goto = match rx.recv() {
            Ok(ToRebuild::Goto(v)) => v,
            _ => return Ok(None),
        };
        for (lane, records, next) in &mut lanes {
            lane.replay_to(records, next, goto, Some(&cancel))?;
        }
        progress.store(1f64.to_bits(), Ordering::Relaxed);
        let digests = lanes.iter().map(|(l, _, _)| l.digest()).collect::<Result<Vec<_>>>()?;
        let _ = tx.send(FromRebuild::Digests(digests));
        match rx.recv() {
            Ok(ToRebuild::Takeover(h)) => Ok(Some((lanes, goto, h, speed))),
            _ => Ok(None),
        }
    }));
    let (lanes, goto, handover, speed) = match replayed {
        Ok(Ok(Some(x))) => x,
        Ok(Ok(None)) => return,
        Ok(Err(e)) => {
            let _ = tx.send(FromRebuild::Failed(format!("{e:#}")));
            return;
        }
        Err(p) => {
            let _ = tx.send(FromRebuild::Failed(format!(
                "the rebuild panicked: {}",
                panic_text(&*p)
            )));
            return;
        }
    };
    // from here this thread holds the session: a failure is the session's
    let Handover { core, mut pending } = *handover;
    let next_q = quantum_at(goto, cfg.quantum_ns);
    let assembled = catch_unwind(AssertUnwindSafe(|| -> Result<Engine> {
        if fault_at_q == Some(next_q) {
            panic!("fault injected at the swap, quantum {next_q}");
        }
        let mut out = Vec::new();
        for (mut lane, records, next) in lanes {
            anyhow::ensure!(
                next == records.len(),
                "{} action(s) were not replayed before the swap",
                records.len() - next
            );
            lane.go_live(next_q, &cfg);
            out.push(lane);
        }
        let mut engine = Engine::assemble(desc, actions, out, twin, next_q, cfg)?;
        engine.set_fault_at(fault_at_q);
        Ok(engine)
    }));
    let mut engine = match assembled {
        Ok(Ok(e)) => e,
        failed => {
            let why = match failed {
                Ok(Err(e)) => format!("{e:#}"),
                Err(p) => format!("the rebuild panicked: {}", panic_text(&*p)),
                Ok(Ok(_)) => unreachable!("matched above"),
            };
            let message = format!("the session could not take over the rebuilt world: {why}");
            let mut runner = Runner {
                core,
                engine: None,
                rebuild: None,
                last_ns: goto,
            };
            runner.fail(message.clone());
            if let Some(r) = pending.reply.take() {
                let _ = r.send(Err(Refused::bad(message)));
            }
            // a failed session answers its control messages until it is closed
            runner.run();
            return;
        }
    };
    engine.set_scheduled(std::mem::take(&mut pending.scheduled));
    // a seat or a shock leaves the market before the swap as it was; a respec does not: from the swap
    // the frames of A are of the new world, and B (the old world, or the twin) has its own
    let q = engine.next_q();
    let since = match pending.purpose {
        Purpose::Respec { twin: true } => [q, q],
        Purpose::Respec { twin: false } => [q, pending.since_q[1]],
        _ => pending.since_q,
    };
    engine.set_since_q(since);
    let mut runner = Runner {
        core,
        last_ns: engine.now_ns(),
        engine: Some(engine),
        rebuild: None,
    };
    runner.after_swap(pending, &speed, began);
    runner.run();
}
