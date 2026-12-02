//! Comparison sessions (protocol §6): the real tape of a window and its simulation, played on one clock.
//!
//! A comparison session plays two tracks of one frame per quantum ([`crate::track`]):
//!
//! * feed `0`, the simulated world of the window from `t = 0` (six hours, no seats, no probes), written at
//!   full speed by a thread of its own, or taken from the cache when a session of the same world already
//!   reached the end of the span;
//! * feed `1`, the real tape of the same span converted ([`crate::realtape::convert`]), also cached.
//!
//! The thread of the session reads both tracks and publishes their quanta in step: while the simulation
//! has not reached the start of the span the session is warming up (`status` `warming` with `progress`);
//! then it is paced against the wall clock like a live session, with the same `play`, `pause`, `speed` and
//! `step`, plus `seek`, which jumps forwards or backwards to the key frame at or before an instant. Frames
//! of one feed published together are merged ([`crate::track::merge`]): a key frame opens a frame and a
//! slow block closes one. A jump restarts the recording of the session ([`Hub::restart`]): what a save
//! keeps is what was played since the last jump.

use crate::cache::{self, Cache, Lease};
use crate::engine::{Engine, EngineConfig, SessionDesc, SERVER};
use crate::hub::{Hub, HubOptions, Msg};
use crate::realtape::{self, ConvertOptions, Depth, Tape, CONVERTER_VERSION};
use crate::refusal::Refused;
use crate::session::{Command, Info, Op, Reply, SavePoint, Session, State, Threads, MAX_SPEED, MAX_STEP};
use crate::settings::{CompareSpan, COMPARE_GRID_Q};
use crate::track::{merge, Track, TrackWriter};
use crate::wire::{self, Envelope, Frame};
use anyhow::{bail, ensure, Context, Result};
use bytes::Bytes;
use marketlab_live::BuildDeps;
use serde_json::{json, Map, Value};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// Wall time a round of publishing may take before control messages are read again.
const ROUND_BUDGET: Duration = Duration::from_millis(30);
/// Longest wall time between two frames while running.
const FLUSH_EVERY: Duration = Duration::from_millis(50);
/// Cadence of the progress events of the warm-up.
const PROGRESS_EVERY: Duration = Duration::from_millis(250);
/// How long a session waits for the simulated world to be built (its description comes from it).
const BUILD_TIMEOUT: Duration = Duration::from_secs(300);

/// Options of a comparison session.
#[derive(Clone, Debug)]
pub struct CompareOptions {
    /// Cadences of the engine of the simulated track.
    pub engine: EngineConfig,
    /// Recording and broadcast.
    pub hub: HubOptions,
    /// Pacing after the warm-up (0 = as fast as possible).
    pub speed: f64,
    /// Stay paused after the warm-up.
    pub start_paused: bool,
    /// Directory the session records into (removed by [`Session::close`]).
    pub dir: PathBuf,
    /// Depth of the real book.
    pub depth: Depth,
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

fn depth_tag(d: Depth) -> String {
    match d {
        Depth::Full => "full".into(),
        Depth::Band { bp } => format!("band{bp}"),
    }
}

/// The name of the cache entry of the simulated world of `desc` (see [`crate::cache`]).
///
/// # Errors
/// Fails if the configuration or the sidecar cannot be read.
pub fn sim_entry(desc: &SessionDesc, cfg: &EngineConfig) -> Result<String> {
    let spec = &desc.spec;
    let config = std::fs::read(&spec.base_config).with_context(|| format!("reading {}", spec.base_config.display()))?;
    let sidecar = match &spec.base_sidecar {
        Some(p) => std::fs::read(p).with_context(|| format!("reading {}", p.display()))?,
        None => Vec::new(),
    };
    let what = format!("{spec:?}");
    let cadence = format!("{} {} {}", cfg.quantum_ns, cfg.key_every_q, cfg.slow_every_q);
    let spec_json = format!("{} {} {:?}", desc.preset, desc.probes, desc.overrides);
    let key = cache::digest([
        SERVER.as_bytes(),
        what.as_bytes(),
        spec_json.as_bytes(),
        &config,
        &sidecar,
        cadence.as_bytes(),
    ]);
    Ok(format!("sim-{}-{}.mlrec", desc.window, &key[..24]))
}

/// The name of the cache entry of a converted span.
pub fn real_entry(token: &str, span: CompareSpan, depth: Depth) -> String {
    format!(
        "real-{token}-{}-{}-{}-v{CONVERTER_VERSION}.mlrec",
        span.from_q,
        span.to_q,
        depth_tag(depth)
    )
}

/// The simulated track of `desc` up to `to_q`, from the cache or written at full speed.
fn sim_track(cache: &Arc<Cache>, desc: &SessionDesc, deps: &BuildDeps, cfg: &EngineConfig, to_q: u64) -> Result<Lease> {
    let name = sim_entry(desc, cfg)?;
    let (desc, deps, cfg) = (desc.clone(), deps.clone(), cfg.clone());
    let produce: cache::Producer = Box::new(move |mut w: TrackWriter, cancel: &AtomicBool, out: &Path| {
        let mut engine = Engine::build(&desc, &deps, cfg)?;
        w.set_hello(engine.hello().clone());
        let to_q = to_q.min(engine.n_quanta());
        while engine.next_q() < to_q {
            if cancel.load(Ordering::Acquire) {
                w.fail("the sessions that used the track are gone");
                return Ok(());
            }
            let mut frames = engine.step()?;
            frames.extend(engine.flush());
            for f in &frames {
                w.push(f)?;
            }
        }
        let mut extra = Map::new();
        extra.insert("track".into(), json!({"kind": "sim", "server": SERVER}));
        w.finish(out, extra)?;
        Ok(())
    });
    cache.acquire(&name, to_q, Value::Null, produce)
}

/// The converted track of a span, from the cache or converted now.
fn real_track(cache: &Arc<Cache>, tape: &Tape, span: CompareSpan, depth: Depth) -> Result<Lease> {
    let opts = ConvertOptions {
        from_q: span.from_q,
        to_q: span.to_q,
        depth,
        key_every_q: COMPARE_GRID_Q,
        feed: 1,
    };
    let feed = realtape::describe(tape, &opts)?;
    let hello = realtape::recording_hello(tape, &opts, feed);
    let name = real_entry(&tape.token, span, depth);
    let tape = tape.clone();
    let produce: cache::Producer = Box::new(move |mut w: TrackWriter, cancel: &AtomicBool, out: &Path| {
        let converted = realtape::convert(&tape, &opts, &mut |f| {
            ensure!(
                !cancel.load(Ordering::Acquire),
                "the sessions that used the track are gone"
            );
            w.push(&f)
        });
        match converted {
            Ok(_) => {
                let mut extra = Map::new();
                extra.insert("track".into(), json!({"kind": "real", "converter": CONVERTER_VERSION}));
                w.finish(out, extra)?;
                Ok(())
            }
            Err(e) => {
                w.fail(&format!("{e:#}"));
                Err(e)
            }
        }
    });
    cache.acquire(&name, span.to_q, hello, produce)
}

/// Waits until a track being written has its description (the simulated world is built).
fn wait_hello(t: &Track) -> Result<Value> {
    let began = Instant::now();
    loop {
        let h = t.hello();
        if !h.is_null() {
            return Ok(h);
        }
        if let Some(e) = t.index().error {
            bail!("{e}");
        }
        ensure!(
            began.elapsed() < BUILD_TIMEOUT,
            "the simulated world took too long to build"
        );
        std::thread::sleep(Duration::from_millis(10));
    }
}

/// The `hello` of a comparison session: the description of the simulated world, its feed and the real one,
/// with the span (protocol §6.2).
fn compare_hello(desc: &SessionDesc, span: CompareSpan, sim: &Value, real: &Value, quantum_ns: i64) -> Result<Value> {
    let mut h = sim.clone();
    let mut sim_feed = sim["session"]["feeds"]
        .get(0)
        .cloned()
        .context("the simulated track has no feed")?;
    sim_feed["label"] = Value::from("sim");
    sim_feed["feed"] = Value::from(0);
    let mut real_feed = real["session"]["feeds"]
        .get(0)
        .cloned()
        .context("the real track has no feed")?;
    real_feed["feed"] = Value::from(1);
    let (from_ns, to_ns) = (span.from_q as i64 * quantum_ns, span.to_q as i64 * quantum_ns);
    let s = &mut h["session"];
    s["id"] = Value::from(desc.id.clone());
    s["name"] = Value::from(desc.name.clone());
    s["kind"] = Value::from("live");
    s["horizon_ns"] = Value::from(to_ns);
    s["warmup_ns"] = Value::from(from_ns);
    s["spec"]["actions"] = json!([]);
    s["spec"]["compare"] = json!({"from_ns": from_ns, "to_ns": to_ns});
    s["compare"] = json!({
        "from_ns": from_ns, "to_ns": to_ns, "grid_ns": COMPARE_GRID_Q as i64 * quantum_ns,
        "sim_horizon_ns": sim["session"]["horizon_ns"],
    });
    s["feeds"] = json!([sim_feed, real_feed]);
    Ok(h)
}

/// Starts a comparison session: takes (or starts writing) both tracks, publishes the `hello` once the
/// simulated world is built and hands the session to its thread.
///
/// # Errors
/// Fails if a track cannot be started, the world cannot be built, or the recording directory cannot be
/// created.
pub fn start(
    desc: SessionDesc,
    span: CompareSpan,
    tape: &Tape,
    cache: &Arc<Cache>,
    deps: &BuildDeps,
    opts: CompareOptions,
) -> Result<Arc<Session>> {
    ensure!(
        span.from_q < span.to_q && span.to_q <= tape.meta.n_steps,
        "the span is not inside the window"
    );
    let quantum_ns = opts.engine.quantum_ns;
    ensure!(quantum_ns == realtape::STEP_NS, "a comparison needs quanta of 100 ms");
    let real = real_track(cache, tape, span, opts.depth)?;
    let sim = sim_track(cache, &desc, deps, &opts.engine, span.to_q)?;
    let sim_hello = wait_hello(&sim.track)?;
    let hello = compare_hello(&desc, span, &sim_hello, &real.track.hello(), quantum_ns)?;
    let bytes = Bytes::from(wire::encode_value(&hello)?);
    let hub = Arc::new(Hub::new(&opts.dir, hello.clone(), bytes, opts.hub.clone())?);
    let info = Arc::new(Mutex::new(Info {
        state: State::WarmingUp,
        now_ns: span.from_q as i64 * quantum_ns,
        speed: opts.speed,
        error: None,
        verify: None,
        achieved_speed: 0.0,
        rebuild: None,
        spec: hello["session"]["spec"].clone(),
        injections: Vec::new(),
        feeds: 2,
        last_rebuild: None,
        compare: None,
    }));
    let (tx, rx) = mpsc::channel::<Command>();
    let threads: Threads = Arc::new(Mutex::new(Vec::new()));
    let now = Instant::now();
    let mut player = Player {
        hub: hub.clone(),
        rx,
        info: info.clone(),
        quantum_ns,
        span,
        feeds: [Feed::new(sim), Feed::new(real)],
        q: span.from_q,
        state: State::WarmingUp,
        after_warmup: if opts.start_paused {
            State::Paused
        } else {
            State::Running
        },
        speed: opts.speed,
        anchor_wall: now,
        anchor_q: span.from_q,
        anchor_epoch_ms: epoch_ms(),
        last_flush: now,
        last_progress: now - PROGRESS_EVERY,
        speed_wall: now,
        speed_q: span.from_q,
        achieved: 0.0,
        hello,
        stop: false,
        need_key: true,
    };
    player.sync_info();
    let thread = std::thread::Builder::new()
        .name(format!("compare-{}", desc.id))
        .spawn(move || {
            player.status(Some(("progress", Value::from(0.0))));
            let outcome = catch_unwind(AssertUnwindSafe(|| player.run()));
            if let Err(p) = outcome {
                let text = p
                    .downcast_ref::<&str>()
                    .map(|s| s.to_string())
                    .or_else(|| p.downcast_ref::<String>().cloned())
                    .unwrap_or_else(|| "panic".into());
                let mut i = lock(&player.info);
                i.state = State::Failed;
                i.error = Some(format!("the comparison panicked: {text}"));
            }
            player.hub.finish();
        })
        .context("spawning the thread of the comparison")?;
    lock(&threads).push(thread);
    Ok(Session::from_parts(desc, tx, hub, info, threads))
}

fn epoch_ms() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0.0, |d| d.as_secs_f64() * 1e3)
}

/// One feed of the session: its track and the chunk decoded last.
struct Feed {
    lease: Lease,
    chunk: Option<(usize, Vec<Frame>)>,
    pending: Vec<Frame>,
}

impl Feed {
    fn new(lease: Lease) -> Feed {
        Feed {
            lease,
            chunk: None,
            pending: Vec::new(),
        }
    }

    /// The frame of quantum `q`.
    fn frame(&mut self, q: u64) -> Result<Frame> {
        let t = &self.lease.track;
        let hit = self
            .chunk
            .as_ref()
            .and_then(|(_, fs)| fs.first().filter(|f| f.q0 <= q).map(|f| (q - f.q0) as usize))
            .filter(|&i| self.chunk.as_ref().is_some_and(|(_, fs)| i < fs.len()));
        let i = match hit {
            Some(i) => i,
            None => {
                let c = t
                    .chunk_of(q)
                    .with_context(|| format!("quantum {q} is not in the track yet"))?;
                let frames = t.chunk(c)?;
                let i = frames
                    .first()
                    .filter(|f| f.q0 <= q)
                    .map(|f| (q - f.q0) as usize)
                    .context("an empty chunk")?;
                self.chunk = Some((c, frames));
                i
            }
        };
        let f = self
            .chunk
            .as_ref()
            .and_then(|(_, fs)| fs.get(i))
            .context("a chunk without the quantum")?;
        ensure!(
            f.q0 == q && f.n == 1,
            "the track has a frame of [{}, {}) where quantum {q} was expected",
            f.q0,
            f.q0 + u64::from(f.n)
        );
        Ok(f.clone())
    }
}

/// The thread of a comparison session.
struct Player {
    hub: Arc<Hub>,
    rx: mpsc::Receiver<Command>,
    info: Arc<Mutex<Info>>,
    quantum_ns: i64,
    span: CompareSpan,
    feeds: [Feed; 2],
    /// The next quantum to publish.
    q: u64,
    state: State,
    after_warmup: State,
    speed: f64,
    anchor_wall: Instant,
    anchor_q: u64,
    anchor_epoch_ms: f64,
    last_flush: Instant,
    last_progress: Instant,
    speed_wall: Instant,
    speed_q: u64,
    achieved: f64,
    hello: Value,
    stop: bool,
    /// The key frame of the position is still owed to the clients: at the start of the span, and after a jump
    /// that had to wait for the simulation. A paused session sends it when the warm-up ends (§6.2).
    need_key: bool,
}

impl Player {
    fn now_ns(&self) -> i64 {
        self.q as i64 * self.quantum_ns
    }

    /// One past the last quantum both tracks hold now.
    fn available(&self) -> Result<u64> {
        let mut end = u64::MAX;
        for f in &self.feeds {
            let ix = f.lease.track.index();
            if let Some(e) = ix.error {
                bail!("{e}");
            }
            end = end.min(ix.end_q);
        }
        Ok(end.min(self.span.to_q))
    }

    fn compare_info(&self) -> Value {
        let [s, r] = &self.feeds;
        json!({
            "from_ns": self.span.from_q as i64 * self.quantum_ns, "to_ns": self.span.to_q as i64 * self.quantum_ns,
            "sim": {"cached": s.lease.cached, "end_ns": s.lease.track.end_q() as i64 * self.quantum_ns},
            "real": {"cached": r.lease.cached, "end_ns": r.lease.track.end_q() as i64 * self.quantum_ns},
        })
    }

    fn sync_info(&self) {
        let mut i = lock(&self.info);
        i.state = self.state;
        i.now_ns = self.now_ns();
        i.speed = self.speed;
        i.achieved_speed = self.achieved;
        i.compare = Some(self.compare_info());
    }

    fn publish_event(&mut self, kind: &str, fields: Map<String, Value>) {
        let ts = self.now_ns();
        if let Ok(bytes) = wire::encode_value(&wire::event(ts, kind, fields)) {
            self.hub.publish(Msg {
                bytes: Bytes::from(bytes),
                env: Envelope::Event,
            });
        }
    }

    fn status(&mut self, extra: Option<(&str, Value)>) {
        self.flush();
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
        let mut m = Map::new();
        m.insert("state".into(), Value::from(name));
        m.insert("speed".into(), Value::from(self.speed));
        if let Some((k, v)) = extra {
            m.insert(k.into(), v);
        }
        self.publish_event("status", m);
        self.sync_info();
    }

    fn fail(&mut self, message: String) {
        self.flush();
        self.state = State::Failed;
        {
            let mut i = lock(&self.info);
            i.error = Some(message.clone());
        }
        let mut m = Map::new();
        m.insert("message".into(), Value::from(message));
        self.publish_event("error", m);
        self.sync_info();
    }

    fn reanchor(&mut self) {
        self.anchor_wall = Instant::now();
        self.anchor_epoch_ms = epoch_ms();
        self.anchor_q = self.q;
        self.speed_wall = self.anchor_wall;
        self.speed_q = self.q;
    }

    /// Wall ms from the instant quantum boundary `q` was due to now (negative: early).
    fn lag_ms(&self, q: u64) -> f64 {
        let due = (q as f64 - self.anchor_q as f64) * self.quantum_ns as f64 / 1e6 / self.speed;
        self.anchor_wall.elapsed().as_secs_f64() * 1e3 - due
    }

    /// Takes quantum `q` of both feeds.
    fn take(&mut self) -> Result<()> {
        let q = self.q;
        for f in &mut self.feeds {
            let fr = f.frame(q)?;
            f.pending.push(fr);
        }
        self.q += 1;
        Ok(())
    }

    /// Publishes what was taken: per feed, merged into frames that start at a key frame or end at a slow
    /// block, in time order.
    fn flush(&mut self) {
        let paced = self.state == State::Running && self.speed > 0.0;
        let lag = if paced { self.lag_ms(self.q).max(0.0) } else { 0.0 };
        let mut out: Vec<Frame> = Vec::new();
        for f in &mut self.feeds {
            let mut run: Vec<Frame> = Vec::new();
            for fr in std::mem::take(&mut f.pending) {
                if fr.is_key() && !run.is_empty() {
                    out.push(merge(std::mem::take(&mut run)).expect("consecutive frames merge"));
                }
                let slow = fr.slow.is_some();
                run.push(fr);
                if slow {
                    out.push(merge(std::mem::take(&mut run)).expect("consecutive frames merge"));
                }
            }
            if !run.is_empty() {
                out.push(merge(run).expect("consecutive frames merge"));
            }
        }
        if out.is_empty() {
            return;
        }
        out.sort_by_key(|f| (f.q0, f.feed));
        for mut f in out {
            if let Some(p) = f.slow.as_mut().and_then(|s| s.perf.as_mut()) {
                p.speed = if paced { self.achieved } else { 0.0 };
                p.lag_ms = lag;
            }
            f.due_ms = None;
            if paced {
                let end = (f.q0 + u64::from(f.n)) as f64;
                let due =
                    self.anchor_epoch_ms + (end - self.anchor_q as f64) * self.quantum_ns as f64 / 1e6 / self.speed;
                f.due_ms = Some(due.round());
            }
            match wire::encode_frame(&f) {
                Ok(bytes) => self.hub.publish(Msg {
                    bytes: Bytes::from(bytes),
                    env: f.envelope(),
                }),
                Err(e) => {
                    self.state = State::Failed;
                    lock(&self.info).error = Some(format!("{e:#}"));
                    return;
                }
            }
        }
        self.last_flush = Instant::now();
    }

    fn finish(&mut self) {
        self.flush();
        self.state = State::Finished;
        self.status(None);
    }

    fn warm_round(&mut self) {
        match self.available() {
            Err(e) => self.fail(format!("{e:#}")),
            Ok(avail) if avail > self.q => {
                self.state = self.after_warmup;
                self.reanchor();
                self.status(None);
                // a paused session shows the quantum it waited for (the start of the span or the target of a
                // jump); a running one sends it with its first round
                if std::mem::take(&mut self.need_key) && self.state == State::Paused {
                    if let Err(e) = self.take() {
                        return self.fail(format!("{e:#}"));
                    }
                    self.flush();
                    self.sync_info();
                }
            }
            Ok(_) => {
                if self.last_progress.elapsed() >= PROGRESS_EVERY {
                    self.last_progress = Instant::now();
                    let sim_end = self.feeds[0].lease.track.end_q();
                    let p = if self.q == 0 {
                        0.0
                    } else {
                        (sim_end as f64 / self.q as f64).min(1.0)
                    };
                    self.status(Some(("progress", Value::from(p))));
                }
            }
        }
    }

    fn run_round(&mut self) {
        let avail = match self.available() {
            Ok(a) => a,
            Err(e) => return self.fail(format!("{e:#}")),
        };
        let target = if self.speed > 0.0 {
            let t = self.anchor_wall.elapsed().as_secs_f64() * self.speed * 1e9 / self.quantum_ns as f64;
            self.anchor_q + t.floor() as u64
        } else {
            u64::MAX
        };
        let upto = target.min(avail).min(self.span.to_q);
        let began = Instant::now();
        while self.q < upto && began.elapsed() < ROUND_BUDGET {
            if let Err(e) = self.take() {
                return self.fail(format!("{e:#}"));
            }
        }
        let caught_up = self.q >= upto;
        if (self.speed > 0.0 && caught_up) || self.last_flush.elapsed() >= FLUSH_EVERY {
            self.flush();
        }
        let wall = self.speed_wall.elapsed().as_secs_f64();
        if wall >= 1.0 {
            self.achieved = (self.q - self.speed_q) as f64 * self.quantum_ns as f64 / 1e9 / wall;
            self.speed_wall = Instant::now();
            self.speed_q = self.q;
            self.sync_info();
        }
        if self.q >= self.span.to_q {
            self.finish();
        }
    }

    /// Time until the next quantum is due (running and paced).
    fn wait(&self) -> Option<Duration> {
        match self.state {
            State::WarmingUp => Some(Duration::from_millis(20)),
            State::Paused | State::Finished | State::Failed | State::Building => Some(Duration::from_millis(200)),
            State::Running if self.speed > 0.0 => {
                let due = (self.q + 1 - self.anchor_q) as f64 * self.quantum_ns as f64 / 1e9 / self.speed;
                let left = due - self.anchor_wall.elapsed().as_secs_f64();
                (left > 0.0).then(|| Duration::from_secs_f64(left.min(0.05)))
            }
            State::Running => {
                // as fast as possible: wait a little only when the tracks have nothing new
                match self.available() {
                    Ok(a) if a <= self.q => Some(Duration::from_millis(10)),
                    _ => None,
                }
            }
        }
    }

    fn run(&mut self) {
        loop {
            if self.stop {
                break;
            }
            match self.wait() {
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
            // the key frames are on a grid of 5 s: a client that fell behind gets the next one
            let _ = self.hub.take_key_request();
            match self.state {
                State::WarmingUp => self.warm_round(),
                State::Running => self.run_round(),
                _ => {}
            }
        }
        self.flush();
    }

    fn handle(&mut self, cmd: Command) {
        let Command { op, reply } = cmd;
        let out = self.apply(op);
        if let Some(r) = reply {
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
                self.flush();
                let snapshot = self.hub.snapshot();
                out.try_send(SavePoint {
                    hello: self.hello.clone(),
                    snapshot,
                })
                .map_err(|_| Refused::bad("the save was given up"))
                .map(|()| Value::Null)
            }
            Op::Seek(t_ns) => self.seek(t_ns),
            Op::Inject(_) | Op::Fork(_) | Op::Respec { .. } | Op::Unschedule { .. } | Op::Book => Err(Refused::bad(
                "a comparison session plays a real tape and its simulation: it takes play, pause, speed, step and seek",
            )),
            _ if !live => Err(Refused::bad(format!("the session is {:?}", self.state).to_lowercase())),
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
                    self.flush();
                    self.state = State::Paused;
                    self.status(None);
                }
                Ok(Value::Null)
            }
            Op::Speed(x) => {
                if !(x.is_finite() && (x == 0.0 || (x > 0.0 && x <= MAX_SPEED))) {
                    return Err(Refused::out_of_range(
                        "x",
                        json!(0),
                        json!(MAX_SPEED),
                        format!("speed must be 0 (as fast as possible) or in (0, {MAX_SPEED}]"),
                    ));
                }
                self.flush();
                self.speed = x;
                self.reanchor();
                self.status(None);
                Ok(Value::Null)
            }
            Op::Step(n) => {
                if self.state != State::Paused {
                    return Err(Refused::bad("step needs a paused session"));
                }
                if n == 0 || n > MAX_STEP {
                    return Err(Refused::out_of_range(
                        "quanta",
                        json!(1),
                        json!(MAX_STEP),
                        format!("step takes 1 to {MAX_STEP} quanta"),
                    ));
                }
                let avail = self.available().map_err(|e| Refused::bad(format!("{e:#}")))?;
                let upto = (self.q + u64::from(n)).min(avail);
                while self.q < upto {
                    self.take().map_err(|e| Refused::bad(format!("{e:#}")))?;
                }
                self.flush();
                if self.q >= self.span.to_q {
                    self.finish();
                } else {
                    self.sync_info();
                }
                Ok(json!({"now_ns": self.now_ns()}))
            }
        }
    }

    /// Jumps to the key frame at or before `t_ns` (inside the span), forwards or backwards.
    fn seek(&mut self, t_ns: i64) -> Reply {
        if self.state == State::Failed {
            return Err(Refused::bad("the session failed"));
        }
        let (from_ns, to_ns) = (
            self.span.from_q as i64 * self.quantum_ns,
            self.span.to_q as i64 * self.quantum_ns,
        );
        if !(from_ns..to_ns).contains(&t_ns) {
            return Err(Refused::out_of_range(
                "t_ns",
                json!(from_ns),
                json!(to_ns - 1),
                format!("a jump lands inside the span [{from_ns}, {to_ns}) ns"),
            ));
        }
        let q = (t_ns / self.quantum_ns) as u64;
        let target = self.span.from_q + (q - self.span.from_q) / COMPARE_GRID_Q * COMPARE_GRID_Q;
        // what was taken goes out, then the stream starts again at the target
        self.flush();
        let from = self.now_ns();
        for f in &mut self.feeds {
            f.pending.clear();
        }
        self.hub.restart(target);
        self.q = target;
        let resume = match self.state {
            State::Finished => State::Paused,
            State::WarmingUp => self.after_warmup,
            s => s,
        };
        let mut m = Map::new();
        m.insert("from_ns".into(), Value::from(from));
        m.insert("to_ns".into(), Value::from(self.now_ns()));
        self.publish_event("jump", m);
        // the phases in force at the target (none in a comparison of the reference model), before its key frames
        self.hub.repeat_phases(self.now_ns());
        let avail = self.available().map_err(|e| Refused::bad(format!("{e:#}")))?;
        if avail > target {
            self.state = resume;
            self.need_key = false;
            self.reanchor();
            // the key frame of the target goes out at once, also when paused
            self.take().map_err(|e| Refused::bad(format!("{e:#}")))?;
            self.flush();
            self.status(None);
        } else {
            // the simulation has not reached it yet: the key frame goes out when it does
            self.after_warmup = resume;
            self.need_key = true;
            self.state = State::WarmingUp;
            self.status(Some(("progress", Value::from(0.0))));
        }
        Ok(json!({"now_ns": target as i64 * self.quantum_ns}))
    }
}
