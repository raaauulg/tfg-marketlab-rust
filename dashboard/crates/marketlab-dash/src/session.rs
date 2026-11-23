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

use crate::engine::{Engine, EngineConfig, SessionDesc, SECOND_NS};
use crate::hub::{Hub, HubOptions, Msg, Snapshot};
use crate::wire::{self, Envelope, Frame};
use anyhow::{anyhow, bail, Context, Result};
use bytes::Bytes;
use marketlab_live::BuildDeps;
use serde_derive::Serialize;
use serde_json::{json, Map, Value};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::{Path, PathBuf};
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
/// Wall time between two progress events of the warm-up.
const PROGRESS_EVERY: Duration = Duration::from_millis(250);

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
    /// Hand over what a saved recording needs ([`SavePoint`]); the file is written off the thread.
    Save(mpsc::SyncSender<SavePoint>),
    /// The book of the kernel at the current boundary (see [`Engine::book_snapshot`]; test routes).
    Book,
    /// End the thread.
    Stop,
}

/// What the simulation thread hands over for a save: the `hello` with the action log so far and the
/// state of the recording at the same boundary.
#[derive(Debug)]
pub struct SavePoint {
    hello: Value,
    snapshot: Snapshot,
}

/// Outcome of a control message: `Ok` with optional details, or the reason it was refused.
pub type Reply = std::result::Result<Value, String>;

struct Command {
    op: Op,
    reply: Option<oneshot::Sender<Reply>>,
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
    /// Make the engine panic at this quantum (tests).
    pub fault_at_q: Option<u64>,
    /// Keep the lag of every paced frame (measurements).
    pub keep_pace_stats: bool,
}

/// A live session. See the module documentation.
pub struct Session {
    /// Session id.
    pub id: String,
    desc: SessionDesc,
    tx: mpsc::Sender<Command>,
    hub: Arc<Hub>,
    info: Arc<Mutex<Info>>,
    pace: Arc<Mutex<PaceStats>>,
    thread: Mutex<Option<JoinHandle<()>>>,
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

impl Session {
    /// Builds the session's world on a new simulation thread and starts it (warm-up first). Returns once
    /// the world is built.
    ///
    /// # Errors
    /// Fails if the world cannot be built or the recording directory cannot be created.
    pub fn start(desc: SessionDesc, deps: BuildDeps, opts: Options) -> Result<Arc<Session>> {
        let (tx, rx) = mpsc::channel::<Command>();
        let (ready_tx, ready_rx) = mpsc::channel::<Result<(Arc<Hub>, Info)>>();
        let info_slot: Arc<Mutex<Info>> = Arc::new(Mutex::new(Info {
            state: State::Building,
            now_ns: 0,
            speed: opts.speed,
            error: None,
            verify: None,
            achieved_speed: 0.0,
        }));
        let pace = Arc::new(Mutex::new(PaceStats::default()));
        let (info2, pace2, desc2) = (info_slot.clone(), pace.clone(), desc.clone());
        let thread = std::thread::Builder::new()
            .name(format!("session-{}", desc.id))
            .spawn(move || {
                let built = catch_unwind(AssertUnwindSafe(|| -> Result<(Engine, Arc<Hub>)> {
                    let mut engine = Engine::build(&desc2, &deps, opts.engine.clone())?;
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
                let _ = ready_tx.send(Ok((hub.clone(), lock(&info2).clone())));
                let mut runner = Runner::new(engine, hub, rx, info2, pace2, &opts);
                runner.run();
            })
            .context("spawning the simulation thread")?;
        let (hub, _) = match ready_rx.recv() {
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
        Ok(Arc::new(Session {
            id: desc.id.clone(),
            desc,
            tx,
            hub,
            info: info_slot,
            pace,
            thread: Mutex::new(Some(thread)),
            created: Instant::now(),
        }))
    }

    /// The description of the session.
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
                let _ = r.send(Err(format!("the session is no longer running ({state:?})")));
            }
        }
        rx
    }

    /// Sends a control message and waits for its outcome (outside an async runtime).
    pub fn call(&self, op: Op) -> Reply {
        self.send(op)
            .blocking_recv()
            .unwrap_or_else(|_| Err("the session ended".to_string()))
    }

    /// Saves the recording so far as `path`. A running session hands over, from its own thread, the
    /// `hello` with the action log and the state of its recording at the current boundary; the file is
    /// written here, copying the chunks in blocks, while the simulation goes on. A finished session is
    /// saved from here alone.
    ///
    /// # Errors
    /// Fails if the recording cannot be written.
    pub fn save_blocking(&self, path: &Path) -> Result<Value> {
        let (tx, rx) = mpsc::sync_channel(1);
        let (hello, snapshot) = match self.call(Op::Save(tx)) {
            Ok(_) => match rx.try_recv() {
                Ok(SavePoint { hello, snapshot }) => (hello, snapshot),
                Err(_) => bail!("the session did not hand over its recording"),
            },
            Err(e) if e.starts_with("the session is no longer running") || e == "the session ended" => {
                (self.final_hello(), self.hub.snapshot())
            }
            Err(e) => return Err(anyhow!(e)),
        };
        let size = self.hub.save_snapshot(snapshot, path, &hello, Map::new())?;
        Ok(json!({"bytes": size}))
    }

    fn final_hello(&self) -> Value {
        // the hub keeps the hello with the action log once the session finished
        let bytes = self.hub.hello();
        wire::decode_value(&bytes).unwrap_or(Value::Null)
    }

    /// Stops the simulation thread, waits for it and removes the recording directory.
    pub fn close(&self) {
        let _ = self.tx.send(Command {
            op: Op::Stop,
            reply: None,
        });
        if let Some(t) = lock(&self.thread).take() {
            let _ = t.join();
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
}

/// The simulation thread.
struct Runner {
    engine: Option<Engine>,
    hub: Arc<Hub>,
    rx: mpsc::Receiver<Command>,
    info: Arc<Mutex<Info>>,
    pace: Arc<Mutex<PaceStats>>,
    keep_pace: bool,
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
}

impl Runner {
    fn new(
        engine: Engine,
        hub: Arc<Hub>,
        rx: mpsc::Receiver<Command>,
        info: Arc<Mutex<Info>>,
        pace: Arc<Mutex<PaceStats>>,
        opts: &Options,
    ) -> Runner {
        let now = Instant::now();
        let quantum_ns = engine.config().quantum_ns;
        let warmup_ns = engine.desc().warmup_ns;
        let horizon_ns = engine.desc().spec.duration_ns;
        Runner {
            engine: Some(engine),
            hub,
            rx,
            info,
            pace,
            keep_pace: opts.keep_pace_stats,
            quantum_ns,
            horizon_ns,
            warmup_ns,
            state: State::WarmingUp,
            after_warmup: if opts.start_paused {
                State::Paused
            } else {
                State::Running
            },
            speed: opts.speed,
            anchor_wall: now,
            anchor_sim: 0,
            last_flush: now,
            last_progress: now,
            speed_wall: now,
            speed_sim: 0,
            achieved: 0.0,
            stop: false,
        }
    }

    fn now_ns(&self) -> i64 {
        self.engine.as_ref().map_or(0, Engine::now_ns)
    }

    fn publish_frame(&mut self, mut f: Frame) {
        if self.state == State::Running && self.speed > 0.0 {
            let end_ns = ((f.q0 + u64::from(f.n)) as i64 * self.quantum_ns).min(self.horizon_ns);
            let lag = self.lag_ms(end_ns);
            // the wall-clock instant the end of the frame was due: now, minus how late it is
            let now_ms = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_or(0.0, |d| d.as_secs_f64() * 1e3);
            f.due_ms = Some((now_ms - lag).round());
            if self.keep_pace {
                let mut p = lock(&self.pace);
                p.lags_ms.push(lag);
                p.quanta.push(f.n);
            }
        }
        match wire::encode_frame(&f) {
            Ok(bytes) => {
                let env = Envelope::Frame {
                    feed: f.feed,
                    q0: f.q0,
                    n: f.n,
                    key: f.is_key(),
                };
                self.hub.publish(Msg {
                    bytes: Bytes::from(bytes),
                    env,
                });
                self.last_flush = Instant::now();
            }
            Err(e) => self.fail(format!("{e:#}")),
        }
    }

    fn publish_event(&mut self, kind: &str, fields: Map<String, Value>) {
        // frames before an event, so that the stream stays in time order
        self.flush();
        let ts = self.now_ns();
        if let Ok(bytes) = wire::encode_value(&wire::event(ts, kind, fields)) {
            self.hub.publish(Msg {
                bytes: Bytes::from(bytes),
                env: Envelope::Event,
            });
        }
    }

    fn status(&mut self, extra: Option<(&str, Value)>) {
        let mut m = Map::new();
        // protocol §2.3: a failed session reports its `error` event and no status of its own
        let name = match self.state {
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
        m.insert("speed".into(), Value::from(self.speed));
        if let Some((k, v)) = extra {
            m.insert(k.into(), v);
        }
        self.publish_event("status", m);
        self.sync_info();
    }

    fn sync_info(&self) {
        let mut i = lock(&self.info);
        i.state = self.state;
        i.now_ns = self.now_ns();
        i.speed = self.speed;
        i.achieved_speed = self.achieved;
    }

    fn fail(&mut self, message: String) {
        self.state = State::Failed;
        // the quanta completed before the failure still go out (a panic inside the simulation leaves the
        // framer at the last whole quantum)
        let frame = self
            .engine
            .as_mut()
            .and_then(|e| catch_unwind(AssertUnwindSafe(|| e.flush())).ok().flatten());
        if let Some(f) = frame {
            self.publish_frame(f);
        }
        if let Some(e) = self.engine.take() {
            // a world that panicked may panic again on drop
            let _ = catch_unwind(AssertUnwindSafe(move || drop(e)));
        }
        let mut m = Map::new();
        m.insert("message".into(), Value::from(message.clone()));
        self.publish_event("error", m);
        lock(&self.info).error = Some(message);
        self.status(None);
        self.hub.finish();
    }

    /// Runs one engine step under `catch_unwind`; publishes the frames that closed.
    fn step(&mut self) -> bool {
        let Some(engine) = self.engine.as_mut() else {
            return false;
        };
        if self.hub.take_key_request() {
            engine.request_key();
        }
        match catch_unwind(AssertUnwindSafe(|| engine.step())) {
            Ok(Ok(frames)) => {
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
        let frame = self.engine.as_mut().and_then(Engine::flush);
        if let Some(f) = frame {
            self.publish_frame(f);
        }
    }

    /// Wall milliseconds from the instant sim time `t_ns` was due to now (negative: early).
    fn lag_ms(&self, t_ns: i64) -> f64 {
        let due = (t_ns - self.anchor_sim) as f64 / self.speed / 1e6;
        self.anchor_wall.elapsed().as_secs_f64() * 1e3 - due
    }

    fn reanchor(&mut self) {
        self.anchor_wall = Instant::now();
        self.anchor_sim = self.now_ns();
        self.speed_wall = self.anchor_wall;
        self.speed_sim = self.anchor_sim;
    }

    fn finish(&mut self) {
        self.flush();
        let fields = self.engine.as_ref().map(Engine::verify_fields);
        match fields {
            Some(Ok(f)) => {
                lock(&self.info).verify = Some(Value::Object(f.clone()));
                self.publish_event("verify", f);
            }
            Some(Err(e)) => return self.fail(format!("{e:#}")),
            None => {}
        }
        self.state = State::Finished;
        self.status(None);
        // the hello of the recording carries the action log
        if let Some(e) = &self.engine {
            let h = e.hello_with_actions();
            if let Ok(b) = wire::encode_value(&h) {
                self.hub.set_hello(h, Bytes::from(b));
            }
        }
        self.hub.finish();
        self.engine = None;
    }

    /// Applies a control message under `catch_unwind`: a panic ends the session as one in a step does.
    fn handle(&mut self, cmd: Command) {
        let out = match catch_unwind(AssertUnwindSafe(|| self.apply(cmd.op))) {
            Ok(out) => out,
            Err(p) => {
                let message = format!("a control message panicked: {}", panic_text(&*p));
                if self.state != State::Failed {
                    self.fail(message.clone());
                }
                Err(message)
            }
        };
        if let Some(r) = cmd.reply {
            let _ = r.send(out);
        }
    }

    fn apply(&mut self, op: Op) -> Reply {
        let live = matches!(self.state, State::WarmingUp | State::Running | State::Paused);
        match op {
            Op::Stop => {
                self.stop = true;
                Ok(Value::Null)
            }
            Op::Save(out) => {
                let hello = match &self.engine {
                    Some(e) => e.hello_with_actions(),
                    None => wire::decode_value(&self.hub.hello()).map_err(|e| format!("{e:#}"))?,
                };
                self.flush();
                let snapshot = self.hub.snapshot();
                out.try_send(SavePoint { hello, snapshot })
                    .map_err(|_| "the save was given up".to_string())?;
                Ok(Value::Null)
            }
            Op::Book => match &self.engine {
                Some(e) => e.book_snapshot().map_err(|e| format!("{e:#}")),
                None => Err("the session has no world".into()),
            },
            _ if !live => Err(format!("the session is {:?}", self.state).to_lowercase()),
            Op::Play => {
                if self.state == State::WarmingUp {
                    self.after_warmup = State::Running;
                } else if self.state == State::Paused {
                    self.state = State::Running;
                    self.reanchor();
                    self.status(None);
                }
                Ok(Value::Null)
            }
            Op::Pause => {
                if self.state == State::WarmingUp {
                    self.after_warmup = State::Paused;
                } else if self.state == State::Running {
                    self.state = State::Paused;
                    self.status(None);
                }
                Ok(Value::Null)
            }
            Op::Speed(x) => {
                if !(x.is_finite() && (x == 0.0 || (x > 0.0 && x <= MAX_SPEED))) {
                    return Err(format!("speed must be 0 (as fast as possible) or in (0, {MAX_SPEED}]"));
                }
                self.speed = x;
                if self.state == State::Running {
                    self.flush();
                    self.reanchor();
                }
                self.status(None);
                Ok(Value::Null)
            }
            Op::Step(n) => {
                if self.state != State::Paused {
                    return Err("step needs a paused session".into());
                }
                if n == 0 || n > MAX_STEP {
                    return Err(format!("step takes 1 to {MAX_STEP} quanta"));
                }
                for _ in 0..n {
                    if self.engine.as_ref().is_none_or(Engine::finished) || !self.step() {
                        break;
                    }
                }
                self.flush();
                if self.engine.as_ref().is_some_and(Engine::finished) {
                    self.finish();
                } else {
                    self.sync_info();
                }
                Ok(json!({"now_ns": self.now_ns()}))
            }
            Op::Inject(action) => {
                let Some(engine) = self.engine.as_mut() else {
                    return Err("the session has no world".into());
                };
                let q = engine.next_q();
                let outcome = engine.inject(&action);
                let (record, reply) = match outcome {
                    Ok(record) => (record.clone(), Ok(record)),
                    Err(e) => (json!({"action": action}), Err(format!("{e:#}"))),
                };
                self.publish_event("action", crate::engine::action_fields(record, q, reply.as_ref().err()));
                reply
            }
            Op::Fork(_) => Err(
                "fork is not available yet: the counterfactual twin arrives with the injections of a \
                                later milestone"
                    .into(),
            ),
        }
    }

    fn run(&mut self) {
        self.sync_info();
        self.status(Some(("progress", Value::from(0.0))));
        // a session without warm-up is paused or running before its first control message is read
        if self.state == State::WarmingUp {
            self.warm_round();
        }
        loop {
            if self.stop {
                break;
            }
            // control messages: wait while nothing runs
            let idle = matches!(self.state, State::Paused | State::Finished | State::Failed);
            let wait = if idle {
                Some(Duration::from_millis(200))
            } else if self.state == State::Running && self.speed > 0.0 {
                self.time_to_next_quantum()
            } else {
                None
            };
            match wait {
                Some(w) if !w.is_zero() => match self.rx.recv_timeout(w) {
                    Ok(cmd) => self.handle(cmd),
                    Err(RecvTimeoutError::Timeout) => {}
                    Err(RecvTimeoutError::Disconnected) => break,
                },
                _ => {}
            }
            loop {
                match self.rx.try_recv() {
                    Ok(cmd) => self.handle(cmd),
                    Err(mpsc::TryRecvError::Empty) => break,
                    Err(mpsc::TryRecvError::Disconnected) => {
                        self.stop = true;
                        break;
                    }
                }
            }
            if self.stop {
                break;
            }
            match self.state {
                State::WarmingUp => self.warm_round(),
                State::Running => self.run_round(),
                _ => {}
            }
        }
        if self.engine.is_some() {
            self.flush();
            self.hub.finish();
        }
        self.engine = None;
    }

    fn time_to_next_quantum(&self) -> Option<Duration> {
        let e = self.engine.as_ref()?;
        let due = (e.next_end_ns() - self.anchor_sim) as f64 / self.speed / 1e9;
        let left = due - self.anchor_wall.elapsed().as_secs_f64();
        (left > 0.0).then(|| Duration::from_secs_f64(left.min(0.2)))
    }

    fn warm_round(&mut self) {
        let began = Instant::now();
        while began.elapsed() < ROUND_BUDGET {
            let Some(e) = self.engine.as_ref() else { return };
            if e.finished() {
                return self.finish();
            }
            if e.now_ns() >= self.warmup_ns {
                self.flush();
                self.state = self.after_warmup;
                self.reanchor();
                self.status(Some(("progress", Value::from(1.0))));
                return;
            }
            if !self.step() {
                return;
            }
        }
        if self.last_progress.elapsed() >= PROGRESS_EVERY {
            self.last_progress = Instant::now();
            let p = self.now_ns() as f64 / self.warmup_ns.max(1) as f64;
            self.status(Some(("progress", Value::from(p.min(1.0)))));
        }
    }

    fn run_round(&mut self) {
        let began = Instant::now();
        let max = self.speed == 0.0;
        loop {
            let Some(e) = self.engine.as_ref() else { return };
            if e.finished() {
                return self.finish();
            }
            let next_end = e.next_end_ns();
            if !max {
                let target = self.anchor_sim as f64 + self.anchor_wall.elapsed().as_secs_f64() * 1e9 * self.speed;
                if (next_end as f64) > target {
                    break;
                }
            }
            if began.elapsed() >= ROUND_BUDGET {
                break;
            }
            let lag = if max { 0.0 } else { self.lag_ms(next_end).max(0.0) };
            let achieved = self.achieved;
            if let Some(e) = self.engine.as_mut() {
                e.set_perf(achieved, lag);
            }
            if !self.step() {
                return;
            }
            if self.last_flush.elapsed() >= FLUSH_EVERY {
                self.flush();
            }
            self.update_achieved();
        }
        // caught up with the wall clock (or out of budget): what is open goes out now
        if !max || self.last_flush.elapsed() >= FLUSH_EVERY {
            self.flush();
        }
        self.sync_info();
    }

    fn update_achieved(&mut self) {
        let dt = self.speed_wall.elapsed().as_secs_f64();
        if dt >= 1.0 {
            let now = self.now_ns();
            self.achieved = (now - self.speed_sim) as f64 / SECOND_NS as f64 / dt;
            self.speed_wall = Instant::now();
            self.speed_sim = now;
        }
    }
}
