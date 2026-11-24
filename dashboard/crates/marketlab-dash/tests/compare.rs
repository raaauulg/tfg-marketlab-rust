//! Comparison sessions end to end: the server binary on a loopback port, a real tape and its simulation on
//! one clock, driven over HTTP and the WebSocket by a client that rebuilds the book of each feed.

use futures_util::{SinkExt, StreamExt};
use marketlab_dash::realtape::{self, RealTapes};
use marketlab_dash::settings::Settings;
use marketlab_dash::wire::{self, Envelope, Frame, EMPTY_PRICE};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};
use tokio_tungstenite::tungstenite::Message;

/// A server process, stopped when dropped.
struct Server {
    child: Child,
    addr: SocketAddr,
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// The tests of this file run one at a time: each starts a server on a port it probes first, and two probing at
/// once would pick the same one (and two simulations at once would only slow each other down).
static SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn tmp(name: &str) -> PathBuf {
    let d = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(format!("dash-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    d
}

/// A free port of the range the tests of this front use (127.0.0.1:8550–8559).
fn port() -> u16 {
    (8550..=8559)
        .find(|p| TcpListener::bind(("127.0.0.1", *p)).is_ok())
        .expect("a free port in 8550-8559")
}

fn serve(dir: &Path, cache: &Path) -> Server {
    let settings = dir.join("dashboard.toml");
    std::fs::write(
        &settings,
        format!(
            "state_dir = \"{}\"\nlibrary_dir = \"{}\"\ncache_dir = \"{}\"\nclient_queue = 4096\n",
            dir.join("live").display(),
            dir.join("library").display(),
            cache.display()
        ),
    )
    .unwrap();
    let addr = format!("127.0.0.1:{}", port());
    let mut child = Command::new(env!("CARGO_BIN_EXE_marketlab-dash"))
        .args(["serve", "--addr", &addr, "--data"])
        .arg(&settings)
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let mut line = String::new();
    BufReader::new(child.stdout.take().unwrap())
        .read_line(&mut line)
        .unwrap();
    let addr = line
        .trim()
        .strip_prefix("listening on http://")
        .unwrap_or_else(|| panic!("unexpected first line {line:?}"))
        .parse()
        .unwrap();
    Server { child, addr }
}

fn http(addr: SocketAddr, method: &str, path: &str, body: Option<&Value>) -> (u16, Value) {
    let mut s = TcpStream::connect(addr).unwrap();
    s.set_read_timeout(Some(Duration::from_secs(600))).unwrap();
    let payload = body.map(|b| b.to_string()).unwrap_or_default();
    let mut req = format!("{method} {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n");
    if body.is_some() {
        req.push_str(&format!(
            "Content-Type: application/json\r\nContent-Length: {}\r\n",
            payload.len()
        ));
    }
    req.push_str("\r\n");
    req.push_str(&payload);
    s.write_all(req.as_bytes()).unwrap();
    let mut raw = Vec::new();
    s.read_to_end(&mut raw).unwrap();
    let split = raw.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
    let head = String::from_utf8_lossy(&raw[..split]).into_owned();
    let status: u16 = head.split_whitespace().nth(1).unwrap().parse().unwrap();
    let mut body = raw[split + 4..].to_vec();
    if head.to_ascii_lowercase().contains("transfer-encoding: chunked") {
        let mut out = Vec::new();
        let mut b = &body[..];
        loop {
            let eol = b.windows(2).position(|w| w == b"\r\n").unwrap();
            let n = usize::from_str_radix(std::str::from_utf8(&b[..eol]).unwrap().trim(), 16).unwrap();
            if n == 0 {
                break;
            }
            out.extend_from_slice(&b[eol + 2..eol + 2 + n]);
            b = &b[eol + 2 + n + 2..];
        }
        body = out;
    }
    (status, serde_json::from_slice(&body).unwrap_or(Value::Null))
}

type Ws = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

/// The book a client keeps for one feed, checked against the touch of every quantum.
#[derive(Default)]
struct Book {
    levels: BTreeMap<(i8, i32), f64>,
    next_q: Option<u64>,
    checked: u64,
    mismatches: u64,
    /// The touch of every quantum, absolute ticks and lots (`-1` = empty side).
    touch: BTreeMap<u64, [i64; 4]>,
}

impl Book {
    fn touch_now(&self) -> (i32, f64, i32, f64) {
        let bid = self.levels.range((1, i32::MIN)..=(1, i32::MAX)).next_back();
        let ask = self.levels.range((-1, i32::MIN)..=(-1, i32::MAX)).next();
        (
            bid.map_or(EMPTY_PRICE, |(k, _)| k.1),
            bid.map_or(0.0, |(_, q)| *q),
            ask.map_or(EMPTY_PRICE, |(k, _)| k.1),
            ask.map_or(0.0, |(_, q)| *q),
        )
    }

    fn apply(&mut self, f: &Frame, price_base: i64) {
        if !f.is_key() {
            assert_eq!(
                Some(f.q0),
                self.next_q,
                "feed {} frame at {} does not continue",
                f.feed,
                f.q0
            );
        }
        let (ks, ss, ps, qs) = match &f.book {
            Some(b) => (
                wire::col::<u16>(&b.k_u16).unwrap(),
                wire::col::<i8>(&b.s_i8).unwrap(),
                wire::col::<i32>(&b.p_i32).unwrap(),
                wire::col::<f64>(&b.q_f64).unwrap(),
            ),
            None => Default::default(),
        };
        if f.is_key() {
            self.levels.clear();
        }
        let bb = wire::col::<i32>(&f.l1.bb_i32).unwrap();
        let bq = wire::col::<f64>(&f.l1.bq_f64).unwrap();
        let ba = wire::col::<i32>(&f.l1.ba_i32).unwrap();
        let aq = wire::col::<f64>(&f.l1.aq_f64).unwrap();
        let mut r = 0;
        for k in 0..f.n as usize {
            while r < ks.len() && usize::from(ks[r]) == k {
                if qs[r] == 0.0 {
                    self.levels.remove(&(ss[r], ps[r]));
                } else {
                    self.levels.insert((ss[r], ps[r]), qs[r]);
                }
                r += 1;
            }
            let want = (bb[k], bq[k], ba[k], aq[k]);
            self.checked += 1;
            if self.touch_now() != want {
                self.mismatches += 1;
            }
            let abs = |p: i32| {
                if p == EMPTY_PRICE {
                    -1
                } else {
                    i64::from(p) + price_base
                }
            };
            self.touch
                .insert(f.q0 + k as u64, [abs(bb[k]), bq[k] as i64, abs(ba[k]), aq[k] as i64]);
        }
        self.next_q = Some(f.q0 + u64::from(f.n));
    }
}

/// What the client keeps of the stream.
#[derive(Default)]
struct Client {
    hello: Option<Value>,
    books: [Book; 2],
    frames: Vec<(u8, u64, u32, bool)>,
    events: Vec<Value>,
    acks: Vec<Value>,
    bytes: u64,
    messages: u64,
}

impl Client {
    fn take(&mut self, b: &[u8]) {
        self.bytes += b.len() as u64;
        self.messages += 1;
        match wire::peek(b).unwrap() {
            Envelope::Frame { feed, q0, n, key, .. } => {
                let f = wire::decode_frame(b).unwrap();
                let base = self.hello.as_ref().unwrap()["session"]["feeds"][feed as usize]["price_base"]
                    .as_i64()
                    .unwrap();
                self.books[feed as usize].apply(&f, base);
                self.frames.push((feed, q0, n, key));
            }
            Envelope::Hello => self.hello = Some(wire::decode_value(b).unwrap()),
            Envelope::Event => self.events.push(wire::decode_value(b).unwrap()),
            Envelope::Ack => self.acks.push(wire::decode_value(b).unwrap()),
        }
    }

    fn state(&self) -> Option<&str> {
        self.events
            .iter()
            .rev()
            .find(|e| e["kind"] == "status")
            .and_then(|e| e["state"].as_str())
    }
}

async fn read_until(ws: &mut Ws, c: &mut Client, wall: Duration, done: impl Fn(&Client) -> bool) -> bool {
    let until = Instant::now() + wall;
    while !done(c) {
        match tokio::time::timeout_at(until.into(), ws.next()).await {
            Ok(Some(Ok(Message::Binary(b)))) => c.take(&b),
            Ok(Some(Ok(_))) => {}
            _ => return false,
        }
    }
    true
}

async fn send(ws: &mut Ws, msg: Value) {
    ws.send(Message::text(msg.to_string())).await.unwrap();
}

fn tape_l1(token: &str) -> Vec<[i64; 4]> {
    let s = Settings::default();
    let tape = RealTapes::new(&s.real_tapes_dir, s.guard()).open(token).unwrap();
    realtape::read_l1(&tape).unwrap()
}

/// Server CPU seconds so far (`utime + stime` of `/proc/<pid>/stat`).
fn cpu_s(pid: u32) -> f64 {
    let text = std::fs::read_to_string(format!("/proc/{pid}/stat")).unwrap_or_default();
    let rest = text.rsplit_once(')').map_or("", |(_, r)| r);
    let f: Vec<&str> = rest.split_whitespace().collect();
    let tick = |i: usize| f.get(i).and_then(|v| v.parse::<f64>().ok()).unwrap_or(0.0);
    (tick(11) + tick(12)) / 100.0
}

fn rss_mib(pid: u32) -> (f64, f64) {
    let text = std::fs::read_to_string(format!("/proc/{pid}/status")).unwrap_or_default();
    let get = |k: &str| {
        text.lines()
            .find_map(|l| l.strip_prefix(k))
            .and_then(|v| v.trim().trim_end_matches("kB").trim().parse::<f64>().ok())
            .map_or(0.0, |kb| kb / 1024.0)
    };
    (get("VmRSS:"), get("VmHWM:"))
}

/// Plays a comparison session as fast as possible to its end and checks what a client rebuilt: both feeds
/// cover the span from a key frame, contiguous, with the touch of every quantum equal to the rows sent,
/// and the touch of the real feed equal to the tape. Returns the client and the session as created.
async fn play_to_end(addr: SocketAddr, preset: &str, from_s: f64, to_s: f64, token: &str) -> (Client, Value, Ws) {
    let began = Instant::now();
    let (st, s) = http(
        addr,
        "POST",
        "/api/sessions",
        Some(&json!({"preset": preset, "compare": true, "from_s": from_s, "to_s": to_s, "speed": 0})),
    );
    assert_eq!(st, 201, "{s}");
    let created_s = began.elapsed().as_secs_f64();
    assert_eq!(s["feeds"], 2);
    let id = s["id"].as_str().unwrap().to_string();
    let (mut ws, _) = tokio_tungstenite::connect_async(format!("ws://{addr}/ws/sessions/{id}?from_q=0"))
        .await
        .unwrap();
    let mut c = Client::default();
    let (from_q, to_q) = ((from_s * 10.0) as u64, (to_s * 10.0) as u64);
    let finished = read_until(&mut ws, &mut c, Duration::from_secs(1200), |c| {
        c.state() == Some("finished") && c.books.iter().all(|b| b.next_q == Some(to_q))
    })
    .await;
    assert!(finished, "the session finished; last state {:?}", c.state());
    println!(
        "{preset} {from_s}-{to_s} s: created in {created_s:.1} s, finished after {:.1} s, {} messages, {} bytes",
        began.elapsed().as_secs_f64(),
        c.messages,
        c.bytes
    );
    let h = c.hello.clone().unwrap();
    let feeds = h["session"]["feeds"].as_array().unwrap();
    assert_eq!(feeds.len(), 2);
    assert_eq!(
        (feeds[0]["source"].as_str(), feeds[1]["source"].as_str()),
        (Some("sim"), Some("real"))
    );
    assert_eq!(feeds[1]["caps"]["groups"], false);
    assert_eq!(feeds[1]["depth"]["mode"], "band");
    assert_eq!(h["session"]["warmup_ns"], from_q as i64 * 100_000_000);
    assert_eq!(h["session"]["horizon_ns"], to_q as i64 * 100_000_000);
    for feed in 0..2u8 {
        let fr: Vec<_> = c.frames.iter().filter(|f| f.0 == feed).collect();
        assert!(
            fr[0].3 && fr[0].1 == from_q,
            "feed {feed} starts with a key frame at {from_q}: {:?}",
            fr[0]
        );
        let last = fr.last().unwrap();
        assert_eq!(
            last.1 + u64::from(last.2),
            to_q,
            "feed {feed} reaches the end of the span"
        );
        let b = &c.books[feed as usize];
        assert_eq!(b.checked, to_q - from_q, "feed {feed}: every quantum once");
        assert_eq!(
            b.mismatches, 0,
            "feed {feed}: the touch rebuilt from the rows is the touch sent"
        );
    }
    // the real feed is the tape
    let l1 = tape_l1(token);
    let bad = (from_q..to_q)
        .filter(|&q| c.books[1].touch.get(&q) != Some(&l1[q as usize + 1]))
        .count();
    assert_eq!(
        bad, 0,
        "the touch of the real feed equals the l1 of the tape at every quantum"
    );
    (c, s, ws)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_comparison_plays_the_tape_and_its_simulation_on_one_clock() {
    let _serial = SERIAL.lock().await;
    let dir = tmp("compare");
    let cache = dir.join("cache");
    let server = serve(&dir, &cache);
    let addr = server.addr;
    // the quiet self-test window, a short span from the start (no warm-up)
    let (mut c, s, mut ws) = play_to_end(addr, "referencia-26sep", 0.0, 20.0, "20260926T00Z").await;
    let id = s["id"].as_str().unwrap().to_string();
    assert_eq!(s["compare"]["from_ns"], 0);
    // a jump backwards lands on the key frame at or before the instant, on both feeds
    send(&mut ws, json!({"id": 1, "op": "seek", "t_ns": 7_300_000_000i64})).await;
    let n0 = c.frames.len();
    assert!(
        read_until(&mut ws, &mut c, Duration::from_secs(30), |c| c
            .acks
            .iter()
            .any(|a| a["id"] == 1))
        .await
    );
    let ack = c.acks.iter().find(|a| a["id"] == 1).unwrap();
    assert_eq!(ack["ok"], true, "{ack}");
    assert!(read_until(&mut ws, &mut c, Duration::from_secs(30), |c| c.frames.len() >= n0 + 2).await);
    let jump = c.events.iter().find(|e| e["kind"] == "jump").expect("a jump event");
    assert_eq!(jump["to_ns"], 5_000_000_000i64);
    let after: Vec<_> = c.frames[n0..n0 + 2].to_vec();
    assert!(after.iter().all(|f| f.1 == 50 && f.3), "{after:?}");
    // the session was finished: it waits paused at the target; a step goes on from there
    send(&mut ws, json!({"id": 2, "op": "step", "quanta": 10})).await;
    assert!(
        read_until(&mut ws, &mut c, Duration::from_secs(30), |c| c
            .acks
            .iter()
            .any(|a| a["id"] == 2))
        .await
    );
    assert_eq!(c.acks.iter().find(|a| a["id"] == 2).unwrap()["ok"], true);
    // a seek outside the span is refused; ops of a live world are refused
    send(&mut ws, json!({"id": 3, "op": "seek", "t_ns": 20_000_000_000i64})).await;
    send(
        &mut ws,
        json!({"id": 4, "op": "inject", "action": {"kind": "perp_shock", "bp": 10}}),
    )
    .await;
    assert!(
        read_until(&mut ws, &mut c, Duration::from_secs(30), |c| c
            .acks
            .iter()
            .any(|a| a["id"] == 4))
        .await
    );
    for id in [3, 4] {
        assert_eq!(c.acks.iter().find(|a| a["id"] == id).unwrap()["ok"], false);
    }
    // play to the end again: the books stay right across the jump
    send(&mut ws, json!({"id": 5, "op": "play"})).await;
    let n_fin = c.events.iter().filter(|e| e["state"] == "finished").count();
    assert!(
        read_until(&mut ws, &mut c, Duration::from_secs(60), |c| c
            .events
            .iter()
            .filter(|e| e["state"] == "finished")
            .count()
            > n_fin)
        .await
    );
    assert_eq!(c.books[0].mismatches + c.books[1].mismatches, 0);
    // the save keeps what was played since the jump
    let (st, saved) = http(
        addr,
        "POST",
        &format!("/api/sessions/{id}/save"),
        Some(&json!({"name": "cmp"})),
    );
    assert_eq!(st, 200, "{saved}");
    let rec = marketlab_dash::recording::Reader::open(&dir.join("library/cmp.mlrec")).unwrap();
    assert_eq!(rec.hello()["session"]["feeds"].as_array().unwrap().len(), 2);
    assert_eq!(rec.chunks[0].q0, 50);
    // a second session of the same window takes both tracks from the cache
    let (st, s2) = http(
        addr,
        "POST",
        "/api/sessions",
        Some(&json!({"preset": "referencia-26sep", "compare": true, "from_s": 0, "to_s": 20, "paused": true})),
    );
    assert_eq!(st, 201, "{s2}");
    let t0 = Instant::now();
    let id2 = s2["id"].as_str().unwrap().to_string();
    loop {
        let (_, l) = http(addr, "GET", "/api/sessions", None);
        let me = l.as_array().unwrap().iter().find(|x| x["id"] == id2).cloned().unwrap();
        if me["compare"]["sim"]["cached"] == true {
            assert_eq!(me["compare"]["real"]["cached"], true);
            break;
        }
        assert!(t0.elapsed() < Duration::from_secs(10), "{me}");
        std::thread::sleep(Duration::from_millis(50));
    }
    // the meta lists the comparison of each preset and its seeds
    let (_, meta) = http(addr, "GET", "/api/meta", None);
    let presets = meta["presets"].as_array().unwrap();
    let compared: Vec<&str> = presets
        .iter()
        .filter(|p| p["compare"]["available"] == true)
        .map(|p| p["window"].as_str().unwrap())
        .collect();
    assert_eq!(compared.len(), 8, "{compared:?}");
    let d = presets.iter().find(|p| p["id"] == "ventana-20260921T12Z").unwrap();
    assert_eq!(d["seeds"][0]["seed"], 103);
    assert_eq!(
        (d["seeds"][1]["seed"].as_u64(), d["seeds"][1]["role"].as_str()),
        (Some(7502), Some("other"))
    );
    for id in [&id, &id2] {
        let (st, _) = http(addr, "DELETE", &format!("/api/sessions/{id}"), None);
        assert_eq!(st, 204);
    }
    // requests a comparison cannot take
    for bad in [
        json!({"preset": "sintetico", "compare": true}),
        json!({"preset": "ventana-20260921T12Z", "compare": true, "from_s": 100, "to_s": 50}),
        json!({"preset": "ventana-20260921T12Z", "compare": true, "seats": 1}),
        json!({"preset": "ventana-20260921T12Z", "from_s": 100}),
    ] {
        let (st, _) = http(addr, "POST", "/api/sessions", Some(&bad));
        assert_eq!(st, 400, "{bad}");
    }
    // a span converted into the library
    let (st, r) = http(
        addr,
        "POST",
        "/api/real",
        Some(&json!({"window": "20260921T12Z", "from_s": 600, "to_s": 610})),
    );
    assert_eq!(st, 201, "{r}");
    // a sealed window, or one that is not of the study, is refused with a code of its own (protocol §6.5),
    // in a conversion and in a comparison session
    for (window, code) in [
        ("20261108T00Z", "sealed"),
        ("20261110T12Z", "sealed"),
        ("../20260921T12Z", "unknown_window"),
        ("20260921T13Z", "unknown_window"),
        ("ETHUSDT", "unknown_window"),
    ] {
        let (st, r) = http(addr, "POST", "/api/real", Some(&json!({"window": window})));
        assert_eq!((st, r["code"].as_str()), (400, Some(code)), "{window}: {r}");
        assert_eq!(r["data"]["window"], window, "{r}");
        let (st, r) = http(
            addr,
            "POST",
            "/api/sessions",
            Some(&json!({"preset": format!("ventana-{window}"), "compare": true})),
        );
        assert_eq!((st, r["code"].as_str()), (400, Some(code)), "ventana-{window}: {r}");
    }
    // a window of the study that no preset offers
    let (st, r) = http(
        addr,
        "POST",
        "/api/sessions",
        Some(&json!({"preset": "ventana-20261001T00Z", "compare": true})),
    );
    assert_eq!((st, r["code"].as_str()), (400, Some("unknown_window")), "{r}");
    // the whole book only for a short span
    let (st, r) = http(
        addr,
        "POST",
        "/api/real",
        Some(&json!({"window": "20260921T12Z", "from_s": 600, "to_s": 2500, "depth": "full"})),
    );
    assert_eq!((st, r["code"].as_str()), (400, Some("out_of_range")), "{r}");
    // one conversion at a time: of two at once, one is told to wait
    let both: Vec<_> = (0..2)
        .map(|i| {
            std::thread::spawn(move || {
                let body = json!({"window": "20260921T12Z", "from_s": 600, "to_s": 2400, "name": format!("two-{i}")});
                http(addr, "POST", "/api/real", Some(&body)).0
            })
        })
        .collect();
    let mut codes: Vec<u16> = both.into_iter().map(|h| h.join().unwrap()).collect();
    codes.sort_unstable();
    assert_eq!(codes, [201, 409], "two conversions at once");
    drop(ws);
    drop(server);
    let _ = std::fs::remove_dir_all(&dir);
}

/// A paused session that jumps past what the simulation has written warms up to the target and then sends the
/// key frame of each feed there, still paused (protocol §6.2), with no step from the client.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_paused_jump_past_the_simulation_sends_the_key_frames_of_the_target() {
    let _serial = SERIAL.lock().await;
    let dir = tmp("compare-jump");
    let cache = dir.join("cache");
    let server = serve(&dir, &cache);
    let addr = server.addr;
    let (st, s) = http(
        addr,
        "POST",
        "/api/sessions",
        Some(&json!({"preset": "referencia-26sep", "compare": true, "from_s": 0, "to_s": 600, "paused": true})),
    );
    assert_eq!(st, 201, "{s}");
    let id = s["id"].as_str().unwrap().to_string();
    let (mut ws, _) = tokio_tungstenite::connect_async(format!("ws://{addr}/ws/sessions/{id}"))
        .await
        .unwrap();
    let mut c = Client::default();
    // paused at the start of the span, with its first quantum
    assert!(
        read_until(&mut ws, &mut c, Duration::from_secs(120), |c| c.state()
            == Some("paused")
            && c.books.iter().all(|b| b.next_q == Some(1)))
        .await,
        "paused at the start; last state {:?}",
        c.state()
    );
    let n0 = (c.frames.len(), c.events.len());
    send(&mut ws, json!({"id": 1, "op": "seek", "t_ns": 300_000_000_000i64})).await;
    let warming = |c: &Client| {
        c.events[n0.1..]
            .iter()
            .any(|e| e["kind"] == "status" && e["state"] == "warming")
    };
    let keyed = |c: &Client| (0..2u8).all(|feed| c.frames[n0.0..].iter().any(|f| f.0 == feed && f.1 == 3000 && f.3));
    assert!(
        read_until(&mut ws, &mut c, Duration::from_secs(30), |c| c
            .acks
            .iter()
            .any(|a| a["id"] == 1)
            && (warming(c) || keyed(c)))
        .await
    );
    assert_eq!(c.acks.iter().find(|a| a["id"] == 1).unwrap()["ok"], true);
    // the target is past the simulation: the session warms up to it
    assert!(
        warming(&c),
        "the jump waits for the simulation: {:?}",
        &c.events[n0.1..]
    );
    let keyed = read_until(&mut ws, &mut c, Duration::from_secs(300), keyed).await;
    assert!(
        keyed,
        "the key frames at 300 s came after the warm-up; frames since the jump {:?}, last state {:?}",
        &c.frames[n0.0..],
        c.state()
    );
    assert_eq!(c.state(), Some("paused"), "the session stays paused");
    assert!(c.books.iter().all(|b| b.next_q == Some(3001) && b.mismatches == 0));
    let (st, _) = http(addr, "DELETE", &format!("/api/sessions/{id}"), None);
    assert_eq!(st, 204);
    drop(ws);
    drop(server);
    let _ = std::fs::remove_dir_all(&dir);
}

/// The default window over the wire: its default span played as fast as possible (the simulation from
/// t = 0, the warm-up included), then again from the cache at 1x and at 4x, with the cost of each. Slow (a
/// few minutes): `cargo test --release -p marketlab-dash --test compare -- --ignored --nocapture`.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore]
async fn the_default_window_compares_over_the_wire() {
    let _serial = SERIAL.lock().await;
    let dir = tmp("compare-default");
    let cache = dir.join("cache");
    let server = serve(&dir, &cache);
    let (addr, pid) = (server.addr, server.child.id());
    let cpu0 = cpu_s(pid);
    let t0 = Instant::now();
    let (_c, s, ws) = play_to_end(addr, "ventana-20260921T12Z", 600.0, 1500.0, "20260921T12Z").await;
    let first_wall = t0.elapsed().as_secs_f64();
    println!(
        "first run (simulation 0-1500 s and conversion): wall {first_wall:.1} s, server CPU {:.1} s, RSS {:?} MiB",
        cpu_s(pid) - cpu0,
        rss_mib(pid)
    );
    let id = s["id"].as_str().unwrap().to_string();
    drop(ws);
    http(addr, "DELETE", &format!("/api/sessions/{id}"), None);
    let cache_bytes: u64 = std::fs::read_dir(&cache)
        .unwrap()
        .flatten()
        .map(|e| e.metadata().map_or(0, |m| m.len()))
        .sum();
    println!("cache after the first run: {cache_bytes} bytes");
    for speed in [1.0, 4.0] {
        let (st, s) = http(
            addr,
            "POST",
            "/api/sessions",
            Some(&json!({"preset": "ventana-20260921T12Z", "compare": true, "speed": speed})),
        );
        assert_eq!(st, 201, "{s}");
        let id = s["id"].as_str().unwrap().to_string();
        let (mut ws, _) = tokio_tungstenite::connect_async(format!("ws://{addr}/ws/sessions/{id}"))
            .await
            .unwrap();
        let mut c = Client::default();
        assert!(
            read_until(&mut ws, &mut c, Duration::from_secs(60), |c| c.state()
                == Some("running"))
            .await
        );
        let (cpu1, w1, b1, q1) = (cpu_s(pid), Instant::now(), c.bytes, c.books[1].next_q.unwrap_or(6000));
        read_until(&mut ws, &mut c, Duration::from_secs(20), |_| false).await;
        let (cpu2, wall, b2, q2) = (
            cpu_s(pid),
            w1.elapsed().as_secs_f64(),
            c.bytes,
            c.books[1].next_q.unwrap(),
        );
        let lags: Vec<f64> = c
            .events
            .iter()
            .filter_map(|e| e.get("lag_ms").and_then(Value::as_f64))
            .collect();
        println!(
            "{speed}x from the cache: {:.2} simulated s per wall s, server CPU {:.3} cores, {:.0} bytes/s on the wire, RSS {:?} MiB, mismatches {} {} {lags:?}",
            (q2 - q1) as f64 / 10.0 / wall,
            (cpu2 - cpu1) / wall,
            (b2 - b1) as f64 / wall,
            rss_mib(pid),
            c.books[0].mismatches,
            c.books[1].mismatches
        );
        assert!(c.books[0].mismatches + c.books[1].mismatches == 0);
        drop(ws);
        http(addr, "DELETE", &format!("/api/sessions/{id}"), None);
    }
    drop(server);
    let _ = std::fs::remove_dir_all(&dir);
}

/// The phase in force is repeated after a jump (protocol §2.5, §6.2): a `halted` announced before the target of
/// a jump backwards reaches the clients after the `jump`, before the key frames of the target, and so does the
/// recording that starts again there; a phase announced after the target does not.
#[test]
fn after_a_jump_the_phase_in_force_at_the_target_comes_before_its_key_frames() {
    use marketlab_dash::compare::{self, CompareOptions};
    use marketlab_dash::engine::EngineConfig;
    use marketlab_dash::hub::HubOptions;
    use marketlab_dash::instrument::{phase_event, PHASE_CONTINUOUS, PHASE_HALTED};
    use marketlab_dash::session::{Op, State};
    use marketlab_dash::settings::{Presets, SessionRequest};
    const SECOND: i64 = 1_000_000_000;
    let _serial = SERIAL.blocking_lock();
    let dir = tmp("compare-phase");
    let settings = Settings {
        cache_dir: dir.join("cache"),
        ..Settings::default()
    };
    let presets = Presets::detect(&settings);
    let req = SessionRequest {
        preset: Some("referencia-26sep".into()),
        compare: Some(true),
        from_s: Some(0.0),
        to_s: Some(20.0),
        ..SessionRequest::default()
    };
    let (desc, span) = presets.resolve_compare(&req, "s-phase").unwrap();
    let tape = RealTapes::new(&settings.real_tapes_dir, presets.guard().clone())
        .open(&desc.window)
        .unwrap();
    let cache = marketlab_dash::cache::Cache::open(&settings.cache_dir, 512).unwrap();
    let opts = CompareOptions {
        engine: EngineConfig::default(),
        hub: HubOptions::default(),
        speed: 0.0,
        start_paused: true,
        dir: dir.join("s-phase"),
        depth: realtape::Depth::Band {
            bp: realtape::DEFAULT_BAND_BP,
        },
    };
    let deps = marketlab_live::BuildDeps::default();
    let s = compare::start(desc, span, &tape, &cache, &deps, opts).unwrap();
    let began = Instant::now();
    while s.info().state != State::Paused {
        assert!(began.elapsed() < Duration::from_secs(300), "the comparison is ready");
        std::thread::sleep(Duration::from_millis(50));
    }
    let announce = |ts: i64, phase: &str| {
        s.hub().publish(marketlab_dash::hub::Msg {
            bytes: wire::encode_value(&phase_event(ts, 0, 0, phase, None, None))
                .unwrap()
                .into(),
            env: Envelope::Event,
        })
    };
    // steps up to an instant (a step stops where the simulation has written so far)
    let step_to = |t: i64| {
        let began = Instant::now();
        loop {
            let now = s.info().now_ns;
            if now >= t {
                assert_eq!(now, t);
                return;
            }
            assert!(began.elapsed() < Duration::from_secs(300), "the simulation reaches {t}");
            let r = s.call(Op::Step(((t - now) / 100_000_000) as u32)).unwrap();
            if r["now_ns"].as_i64() == Some(now) {
                std::thread::sleep(Duration::from_millis(50));
            }
        }
    };
    // halted from 1 s on, continuous again from 12 s
    step_to(SECOND);
    announce(SECOND, PHASE_HALTED);
    step_to(12 * SECOND);
    announce(12 * SECOND, PHASE_CONTINUOUS);
    let mut rx = s.hub().receiver();
    // backwards to 7.3 s: the key frame at 5 s, where the market is halted
    let r = s.call(Op::Seek(7_300_000_000)).unwrap();
    assert_eq!(r["now_ns"], 5 * SECOND);
    let mut after: Vec<String> = Vec::new();
    while let Ok(m) = rx.try_recv() {
        after.push(match wire::peek(&m.bytes).unwrap() {
            Envelope::Frame { feed, q0, key, .. } => format!("f{feed}@{q0}{}", if key { "k" } else { "" }),
            _ => {
                let v = wire::decode_value(&m.bytes).unwrap();
                match v["kind"].as_str().unwrap_or("") {
                    "phase" => format!("phase {}@{}", v["phase"].as_str().unwrap(), v["ts"]),
                    k => k.to_string(),
                }
            }
        });
    }
    let j = after.iter().position(|a| a == "jump").expect("a jump event");
    assert_eq!(
        &after[j..j + 4],
        ["jump", "phase halted@1000000000", "f0@50k", "f1@50k"],
        "{after:?}"
    );
    assert!(!after.iter().any(|a| a.contains("continuous")), "{after:?}");
    // the recording starts again at the jump, with the same messages
    let out = dir.join("after-jump.mlrec");
    let hello = wire::decode_value(&s.hub().hello()).unwrap();
    s.hub().save(&out, &hello, serde_json::Map::new()).unwrap();
    let rec = marketlab_dash::recording::Reader::open(&out).unwrap();
    let first: Vec<Value> = rec.chunk(0).unwrap()[..2]
        .iter()
        .map(|m| wire::decode_value(m).unwrap())
        .collect();
    assert_eq!(first[0]["kind"], "jump");
    assert_eq!(
        (first[1]["kind"].as_str(), first[1]["phase"].as_str()),
        (Some("phase"), Some("halted"))
    );
    s.close();
    let _ = std::fs::remove_dir_all(&dir);
}
