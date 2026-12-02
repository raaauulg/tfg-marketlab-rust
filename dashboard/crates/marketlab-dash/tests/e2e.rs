//! The server end to end: the binary on a free loopback port, driven over HTTP and WebSocket.

mod common;

use futures_util::{SinkExt, StreamExt};
use marketlab_dash::wire::{self, Envelope};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};
use tokio_tungstenite::tungstenite::Message;

/// A server process, stopped when dropped.
struct Server {
    child: Child,
    addr: SocketAddr,
    dir: PathBuf,
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn settings(dir: &Path, extra: &str) -> PathBuf {
    let path = dir.join("dashboard.toml");
    let text = format!(
        "state_dir = \"{}\"\nlibrary_dir = \"{}\"\nclient_queue = 32\nsocket_send_buffer = 8192\n{extra}",
        dir.join("live").display(),
        dir.join("library").display()
    );
    std::fs::write(&path, text).unwrap();
    path
}

fn serve(dir: &Path, args: &[&str]) -> Server {
    let mut child = Command::new(env!("CARGO_BIN_EXE_marketlab-dash"))
        .arg("serve")
        .args(["--addr", "127.0.0.1:0", "--data"])
        .arg(dir.join("dashboard.toml"))
        .args(args)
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
    Server {
        child,
        addr,
        dir: dir.to_path_buf(),
    }
}

/// A minimal HTTP/1.1 exchange: `(status, headers, body)`.
fn http(
    addr: SocketAddr,
    method: &str,
    path: &str,
    body: Option<&Value>,
    headers: &[(&str, &str)],
) -> (u16, String, Vec<u8>) {
    let mut s = TcpStream::connect(addr).unwrap();
    s.set_read_timeout(Some(Duration::from_secs(60))).unwrap();
    let payload = body.map(|b| b.to_string()).unwrap_or_default();
    let mut req = format!("{method} {path} HTTP/1.1\r\n");
    // a `Host` among the headers replaces the server's own
    if !headers.iter().any(|(k, _)| k.eq_ignore_ascii_case("host")) {
        req.push_str(&format!("Host: {addr}\r\n"));
    }
    req.push_str("Connection: close\r\n");
    for (k, v) in headers {
        req.push_str(&format!("{k}: {v}\r\n"));
    }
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
    let split = raw.windows(4).position(|w| w == b"\r\n\r\n").expect("a response head");
    let head = String::from_utf8_lossy(&raw[..split]).into_owned();
    let mut body = raw[split + 4..].to_vec();
    let status: u16 = head.split_whitespace().nth(1).unwrap().parse().unwrap();
    if head.to_ascii_lowercase().contains("transfer-encoding: chunked") {
        body = dechunk(&body);
    }
    (status, head, body)
}

fn dechunk(mut b: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    loop {
        let eol = b.windows(2).position(|w| w == b"\r\n").unwrap();
        let n = usize::from_str_radix(std::str::from_utf8(&b[..eol]).unwrap().trim(), 16).unwrap();
        if n == 0 {
            return out;
        }
        out.extend_from_slice(&b[eol + 2..eol + 2 + n]);
        b = &b[eol + 2 + n + 2..];
    }
}

fn json_of(body: &[u8]) -> Value {
    serde_json::from_slice(body).unwrap_or_else(|_| panic!("not JSON: {}", String::from_utf8_lossy(body)))
}

type Ws = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

async fn connect(addr: SocketAddr, path: &str) -> Ws {
    let (ws, _) = tokio_tungstenite::connect_async(format!("ws://{addr}{path}"))
        .await
        .unwrap();
    ws
}

/// What a client keeps of the stream.
#[derive(Default)]
struct Seen {
    hello: Option<Value>,
    frames: Vec<(u64, u32, bool)>,
    events: Vec<Value>,
    acks: Vec<Value>,
    bytes: u64,
}

impl Seen {
    fn take(&mut self, bytes: &[u8]) {
        self.bytes += bytes.len() as u64;
        match wire::peek(bytes).unwrap() {
            Envelope::Frame { q0, n, key, .. } => self.frames.push((q0, n, key)),
            Envelope::Hello => self.hello = Some(wire::decode_value(bytes).unwrap()),
            Envelope::Event => self.events.push(wire::decode_value(bytes).unwrap()),
            Envelope::Ack => self.acks.push(wire::decode_value(bytes).unwrap()),
        }
    }

    fn end_q(&self) -> u64 {
        self.frames.last().map_or(0, |&(q0, n, _)| q0 + u64::from(n))
    }

    /// Frames are contiguous except where a key frame restarts them.
    fn check_continuity(&self) {
        assert!(self.frames[0].2, "the first frame is a key frame");
        for w in self.frames.windows(2) {
            let ((a, n, _), (b, _, key)) = (w[0], w[1]);
            assert!(key || b == a + u64::from(n), "frame at {b} does not continue {a}+{n}");
        }
    }
}

async fn read_for(ws: &mut Ws, seen: &mut Seen, wall: Duration) {
    let until = Instant::now() + wall;
    while let Ok(Some(Ok(m))) = tokio::time::timeout_at(until.into(), ws.next()).await {
        if let Message::Binary(b) = m {
            seen.take(&b);
        }
    }
}

async fn read_until_ack(ws: &mut Ws, seen: &mut Seen, id: i64) -> Value {
    let until = Instant::now() + Duration::from_secs(30);
    loop {
        let m = tokio::time::timeout_at(until.into(), ws.next())
            .await
            .expect("an ack in time")
            .unwrap()
            .unwrap();
        if let Message::Binary(b) = m {
            seen.take(&b);
            if let Some(a) = seen.acks.last() {
                if a["id"] == id {
                    return a.clone();
                }
            }
        }
    }
}

async fn send(ws: &mut Ws, msg: Value) {
    ws.send(Message::text(msg.to_string())).await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_client_drives_a_live_session() {
    let dir = common::tmp("e2e-live");
    settings(&dir, "");
    let srv = tokio::task::spawn_blocking({
        let dir = dir.clone();
        move || serve(&dir, &[])
    })
    .await
    .unwrap();
    let addr = srv.addr;
    let get = |p: &'static str| tokio::task::spawn_blocking(move || http(addr, "GET", p, None, &[]));

    let (st, _, body) = get("/api/meta").await.unwrap();
    assert_eq!(st, 200);
    let meta = json_of(&body);
    assert_eq!(meta["proto"], 1);
    let synth = meta["presets"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["id"] == "sintetico")
        .unwrap()
        .clone();
    assert_eq!(synth["available"], true);

    let req = json!({"preset": "sintetico", "seed": 1, "duration_s": 120, "warmup_s": 2, "seats": 1, "speed": 2});
    let (st, _, body) = tokio::task::spawn_blocking(move || http(addr, "POST", "/api/sessions", Some(&req), &[]))
        .await
        .unwrap();
    assert_eq!(st, 201, "{}", String::from_utf8_lossy(&body));
    let session = json_of(&body);
    let id = session["id"].as_str().unwrap().to_string();
    // one live session at a time
    let again = json!({"preset": "sintetico", "duration_s": 10});
    let (st, _, body) = tokio::task::spawn_blocking(move || http(addr, "POST", "/api/sessions", Some(&again), &[]))
        .await
        .unwrap();
    assert_eq!(st, 409);
    assert_eq!(json_of(&body)["code"], "max_live");
    // the guard: a bad preset, an unknown field
    let bad = json!({"preset": "ventana-20261108T00Z"});
    let (st, _, _) = tokio::task::spawn_blocking(move || http(addr, "POST", "/api/sessions", Some(&bad), &[]))
        .await
        .unwrap();
    assert_eq!(st, 409, "the limit is checked first");

    let ws_path = format!("/ws/sessions/{id}");
    let mut ws = connect(addr, &ws_path).await;
    let mut seen = Seen::default();
    read_for(&mut ws, &mut seen, Duration::from_millis(1500)).await;
    let hello = seen.hello.clone().expect("hello first");
    assert_eq!(hello["session"]["id"], id.as_str());
    assert!(seen.frames.len() > 5, "history and live frames: {}", seen.frames.len());
    assert_eq!(seen.frames[0].0, 0, "history from the start");
    seen.check_continuity();
    assert!(seen
        .events
        .iter()
        .any(|e| e["kind"] == "status" && e["state"] == "running"));

    // controls
    send(&mut ws, json!({"id": 1, "op": "pause"})).await;
    assert_eq!(read_until_ack(&mut ws, &mut seen, 1).await["ok"], true);
    read_for(&mut ws, &mut seen, Duration::from_millis(200)).await;
    let paused_at = seen.end_q();
    send(&mut ws, json!({"id": 2, "op": "step", "quanta": 5})).await;
    assert_eq!(read_until_ack(&mut ws, &mut seen, 2).await["ok"], true);
    read_for(&mut ws, &mut seen, Duration::from_millis(300)).await;
    assert_eq!(seen.end_q(), paused_at + 5, "a step of 5 quanta");
    send(&mut ws, json!({"id": 3, "op": "speed", "x": 99})).await;
    let a = read_until_ack(&mut ws, &mut seen, 3).await;
    assert_eq!(a["ok"], false);
    assert!(a["reason"].as_str().unwrap().contains("speed"));
    send(
        &mut ws,
        json!({"id": 4, "op": "inject", "action": {"kind": "perp_shock", "at_ns": 1, "bp": 10}}),
    )
    .await;
    let a = read_until_ack(&mut ws, &mut seen, 4).await;
    assert_eq!(a["ok"], false);
    // a shock in the past: refused with the earliest instant it can take
    assert_eq!(a["code"], "too_late", "{a}");
    assert!(a["data"]["earliest_ns"].as_i64().unwrap() > 1, "{a}");
    send(
        &mut ws,
        json!({"id": 5, "op": "inject", "action": {"kind": "cancel_all", "seat": 0}}),
    )
    .await;
    assert_eq!(read_until_ack(&mut ws, &mut seen, 5).await["ok"], true);
    ws.send(Message::text("not json")).await.unwrap();
    let until = Instant::now() + Duration::from_secs(10);
    while !seen.acks.iter().any(|a| a["id"].is_null() && a["ok"] == false) && Instant::now() < until {
        read_for(&mut ws, &mut seen, Duration::from_millis(100)).await;
    }
    assert!(
        seen.acks.iter().any(|a| a["id"].is_null() && a["ok"] == false),
        "a malformed message is answered"
    );
    send(&mut ws, json!({"id": 6, "op": "speed", "x": 20})).await;
    assert_eq!(read_until_ack(&mut ws, &mut seen, 6).await["ok"], true);
    send(&mut ws, json!({"id": 7, "op": "play"})).await;
    assert_eq!(read_until_ack(&mut ws, &mut seen, 7).await["ok"], true);
    assert!(seen
        .events
        .iter()
        .any(|e| e["kind"] == "action" && e["action"]["action"]["kind"] == "cancel_all" && e["ok"] == true));

    // a slow client (small receive buffer, not reading) does not hold the session or the fast client
    let slow_sock = tokio::net::TcpSocket::new_v4().unwrap();
    slow_sock.set_recv_buffer_size(4096).unwrap();
    let stream = slow_sock.connect(addr).await.unwrap();
    let stream = tokio_tungstenite::MaybeTlsStream::Plain(stream);
    let (mut slow, _) = tokio_tungstenite::client_async(format!("ws://{addr}{ws_path}"), stream)
        .await
        .unwrap();
    let before = seen.end_q();
    let t0 = Instant::now();
    read_for(&mut ws, &mut seen, Duration::from_secs(3)).await;
    let advanced = (seen.end_q() - before) as f64 * 0.1;
    let rate = advanced / t0.elapsed().as_secs_f64();
    let (_, _, body) = tokio::task::spawn_blocking(move || http(addr, "GET", "/api/sessions", None, &[]))
        .await
        .unwrap();
    let now_s = json_of(&body)[0]["now_ns"].as_f64().unwrap() / 1e9;
    // the session kept its pace (on a loaded machine it may fall below 20x) and the fast client kept up
    // with the session, whatever the other client did
    assert!(rate > 5.0, "the session ran on while a client stalled: {rate:.1}x");
    assert!(
        seen.end_q() as f64 * 0.1 + 2.0 >= now_s,
        "the fast client is {:.1} s behind",
        now_s - seen.end_q() as f64 * 0.1
    );
    seen.check_continuity();
    let mut slow_seen = Seen::default();
    read_for(&mut slow, &mut slow_seen, Duration::from_secs(2)).await;
    assert!(slow_seen.hello.is_some());
    slow_seen.check_continuity();
    assert!(
        slow_seen.end_q() + 30 >= seen.end_q(),
        "the slow client caught up: {} vs {}",
        slow_seen.end_q(),
        seen.end_q()
    );
    let gaps = slow_seen
        .frames
        .windows(2)
        .filter(|w| w[1].0 != w[0].0 + u64::from(w[0].1))
        .count();
    assert!(gaps >= 1, "the slow client lost frames and was resumed at a key frame");
    eprintln!(
        "slow client: {} frames, {gaps} gap(s), {} bytes; fast client: {} frames at {rate:.1}x",
        slow_seen.frames.len(),
        slow_seen.bytes,
        seen.frames.len()
    );
    drop(slow);

    // a late client asks for recent history only
    let mut late = connect(addr, &format!("{ws_path}?from_q={}", seen.end_q().saturating_sub(20))).await;
    let mut late_seen = Seen::default();
    read_for(&mut late, &mut late_seen, Duration::from_millis(800)).await;
    late_seen.check_continuity();
    let first = late_seen.frames[0].0;
    assert!(
        first > 0 && first + 120 >= seen.end_q().saturating_sub(20),
        "history from the chunk of from_q: {first}"
    );
    drop(late);

    // save, list, download with a range
    let save_path = format!("/api/sessions/{id}/save");
    let save = json!({"name": "e2e-run"});
    let (st, _, body) = tokio::task::spawn_blocking(move || http(addr, "POST", &save_path, Some(&save), &[]))
        .await
        .unwrap();
    assert_eq!(st, 200, "{}", String::from_utf8_lossy(&body));
    assert_eq!(json_of(&body)["name"], "e2e-run.mlrec");
    let (st, _, body) = get("/api/recordings").await.unwrap();
    assert_eq!(st, 200);
    let list = json_of(&body);
    assert_eq!(list[0]["name"], "e2e-run.mlrec");
    assert_eq!(list[0]["session"]["preset"], "sintetico");
    let (st, head, body) = tokio::task::spawn_blocking(move || {
        http(
            addr,
            "GET",
            "/api/recordings/e2e-run.mlrec",
            None,
            &[("Range", "bytes=0-6")],
        )
    })
    .await
    .unwrap();
    assert_eq!(st, 206);
    assert!(head.to_ascii_lowercase().contains("content-range: bytes 0-6/"));
    assert_eq!(body, b"MLREC1\n");
    let (st, _, body) = get("/api/recordings/e2e-run.mlrec").await.unwrap();
    assert_eq!(st, 200);
    let r = marketlab_dash::recording::Reader::from_bytes(body).unwrap();
    assert!(!r.chunks.is_empty());
    let (st, _, _) = get("/api/recordings/..%2Fdashboard.toml").await.unwrap();
    assert_ne!(st, 200);
    let (st, _, _) = get("/api/nothing").await.unwrap();
    assert_eq!(st, 404);

    // close
    send(&mut ws, json!({"id": 8, "op": "pause"})).await;
    let _ = read_until_ack(&mut ws, &mut seen, 8).await;
    let del = format!("/api/sessions/{id}");
    let (st, _, _) = tokio::task::spawn_blocking(move || http(addr, "DELETE", &del, None, &[]))
        .await
        .unwrap();
    assert_eq!(st, 204);
    let (st, _, body) = get("/api/sessions").await.unwrap();
    assert_eq!((st, json_of(&body)), (200, json!([])));
    assert!(
        !srv.dir.join("live").join(&id).exists(),
        "the unsaved recording is removed"
    );
    drop(ws);
    drop(srv);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn the_guard_refuses_sealed_inputs_behind_a_link() {
    let dir = common::tmp("e2e-guard");
    // a configuration directory that is a link into the sealed capture
    std::os::unix::fs::symlink("/data/capturer", dir.join("cfg")).unwrap();
    settings(
        &dir,
        &format!("window_configs_dir = \"{}\"\n", dir.join("cfg").display()),
    );
    let srv = serve(&dir, &[]);
    let (_, _, body) = http(srv.addr, "GET", "/api/meta", None, &[]);
    let meta = json_of(&body);
    let p = meta["presets"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["id"] == "ventana-20261016T12Z")
        .unwrap()
        .clone();
    assert_eq!(p["available"], false);
    assert!(p["missing"].as_str().unwrap().contains("/data/capturer"), "{p}");
    let (st, _, body) = http(
        srv.addr,
        "POST",
        "/api/sessions",
        Some(&json!({"preset": "ventana-20261016T12Z"})),
        &[],
    );
    assert_eq!(st, 400);
    assert!(String::from_utf8_lossy(&body).contains("not available"));
    let (st, _, _) = http(
        srv.addr,
        "POST",
        "/api/sessions",
        Some(&json!({"preset": "sintetico", "symbol": "ETHUSDT"})),
        &[],
    );
    assert!((400..500).contains(&st), "an unknown field is refused: {st}");
    drop(srv);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn offline_serves_recordings_only_and_remote_addresses_are_refused() {
    let dir = common::tmp("e2e-offline");
    settings(&dir, "");
    let srv = serve(&dir, &["--offline"]);
    let (st, _, body) = http(srv.addr, "GET", "/api/meta", None, &[]);
    assert_eq!(st, 200);
    assert_eq!(json_of(&body)["offline"], true);
    let (st, _, _) = http(
        srv.addr,
        "POST",
        "/api/sessions",
        Some(&json!({"preset": "sintetico"})),
        &[],
    );
    assert_eq!(st, 403);
    drop(srv);
    let out = Command::new(env!("CARGO_BIN_EXE_marketlab-dash"))
        .args(["serve", "--addr", "0.0.0.0:0", "--data"])
        .arg(dir.join("dashboard.toml"))
        .output()
        .unwrap();
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("not a loopback address"));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn the_front_end_is_served_with_a_fallback_to_index() {
    let dir = common::tmp("e2e-web");
    settings(&dir, "");
    let web = dir.join("web");
    std::fs::create_dir_all(web.join("assets")).unwrap();
    std::fs::write(web.join("index.html"), "<!doctype html><title>t</title>").unwrap();
    std::fs::write(web.join("assets/app.js"), "console.log(1)").unwrap();
    let srv = serve(&dir, &["--web", web.to_str().unwrap()]);
    let (st, head, body) = http(srv.addr, "GET", "/", None, &[]);
    assert_eq!(st, 200);
    assert!(head.contains("text/html"));
    assert!(body.starts_with(b"<!doctype html>"));
    let (st, head, _) = http(srv.addr, "GET", "/assets/app.js", None, &[]);
    assert_eq!(st, 200);
    assert!(head.contains("text/javascript"));
    let (st, _, body) = http(srv.addr, "GET", "/live/s-1", None, &[]);
    assert_eq!(st, 200, "a route of the application loads index.html");
    assert!(body.starts_with(b"<!doctype html>"));
    let (st, _, _) = http(srv.addr, "GET", "/assets/missing.js", None, &[]);
    assert_eq!(st, 404);
    drop(srv);
    let _ = std::fs::remove_dir_all(&dir);
}

/// Levels of one side, best first: `(price offset, lots)`.
type Levels = Vec<(i64, i64)>;

/// The book a client rebuilds from the frames it received: `(bids, asks)`.
fn rebuild_book(frames: &[Vec<u8>]) -> (Levels, Levels) {
    use std::collections::BTreeMap;
    let (mut bids, mut asks) = (BTreeMap::<i64, i64>::new(), BTreeMap::<i64, i64>::new());
    for bytes in frames {
        let f = wire::decode_frame(bytes).unwrap();
        let Some(b) = &f.book else { continue };
        let k: Vec<u16> = wire::col(&b.k_u16).unwrap();
        let s: Vec<i8> = wire::col(&b.s_i8).unwrap();
        let p: Vec<i32> = wire::col(&b.p_i32).unwrap();
        let q: Vec<f64> = wire::col(&b.q_f64).unwrap();
        if f.is_key() {
            bids.clear();
            asks.clear();
        }
        for i in 0..k.len() {
            let side = if s[i] > 0 { &mut bids } else { &mut asks };
            if q[i] == 0.0 {
                side.remove(&i64::from(p[i]));
            } else {
                side.insert(i64::from(p[i]), q[i] as i64);
            }
        }
    }
    (bids.into_iter().rev().collect(), asks.into_iter().collect())
}

/// Reads for `wall`, keeping the frames as they came.
async fn read_frames(ws: &mut Ws, raw: &mut Vec<Vec<u8>>, seen: &mut Seen, wall: Duration) {
    let until = Instant::now() + wall;
    while let Ok(Some(Ok(m))) = tokio::time::timeout_at(until.into(), ws.next()).await {
        if let Message::Binary(b) = m {
            if matches!(wire::peek(&b).unwrap(), Envelope::Frame { .. }) {
                raw.push(b.to_vec());
            }
            seen.take(&b);
        }
    }
}

fn levels(v: &Value) -> Levels {
    v.as_array()
        .unwrap()
        .iter()
        .map(|r| (r[0].as_i64().unwrap(), r[1].as_i64().unwrap()))
        .collect()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_debug_route_gives_the_kernel_book_and_a_client_starts_with_the_state() {
    let dir = common::tmp("e2e-debug");
    settings(&dir, "");
    // without the option the route does not exist
    let plain = tokio::task::spawn_blocking({
        let dir = dir.clone();
        move || serve(&dir, &[])
    })
    .await
    .unwrap();
    let addr = plain.addr;
    let (st, _, body) =
        tokio::task::spawn_blocking(move || http(addr, "GET", "/api/sessions/nope/debug/book", None, &[]))
            .await
            .unwrap();
    assert_eq!(st, 404);
    assert!(String::from_utf8_lossy(&body).contains("no route"));
    drop(plain);

    let srv = tokio::task::spawn_blocking({
        let dir = dir.clone();
        move || serve(&dir, &["--debug-api"])
    })
    .await
    .unwrap();
    let addr = srv.addr;
    let (st, _, body) =
        tokio::task::spawn_blocking(move || http(addr, "GET", "/api/sessions/nope/debug/book", None, &[]))
            .await
            .unwrap();
    assert_eq!(st, 404);
    assert!(String::from_utf8_lossy(&body).contains("no session"));
    let req = json!({"preset": "sintetico", "duration_s": 60, "warmup_s": 3, "paused": true});
    let (st, _, body) = tokio::task::spawn_blocking(move || http(addr, "POST", "/api/sessions", Some(&req), &[]))
        .await
        .unwrap();
    assert_eq!(st, 201, "{}", String::from_utf8_lossy(&body));
    let id = json_of(&body)["id"].as_str().unwrap().to_string();
    // wait for the end of the warm-up
    let list = move || http(addr, "GET", "/api/sessions", None, &[]);
    let until = Instant::now() + Duration::from_secs(60);
    while json_of(&tokio::task::spawn_blocking(list).await.unwrap().2)[0]["state"] != "paused" {
        assert!(Instant::now() < until, "the warm-up ends");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }

    let mut ws = connect(addr, &format!("/ws/sessions/{id}")).await;
    let mut raw: Vec<Vec<u8>> = Vec::new();
    let mut seen = Seen::default();
    read_frames(&mut ws, &mut raw, &mut seen, Duration::from_millis(1500)).await;
    // the first message after hello is the state of the session now
    assert_eq!(seen.events[0]["kind"], "status");
    assert_eq!(seen.events[0]["state"], "paused");
    let book_path = format!("/api/sessions/{id}/debug/book");
    for round in 0..3 {
        if round > 0 {
            send(&mut ws, json!({"id": round, "op": "step", "quanta": 7 * round})).await;
            read_frames(&mut ws, &mut raw, &mut seen, Duration::from_millis(800)).await;
        }
        let p = book_path.clone();
        let (st, _, body) = tokio::task::spawn_blocking(move || http(addr, "GET", &p, None, &[]))
            .await
            .unwrap();
        assert_eq!(st, 200, "{}", String::from_utf8_lossy(&body));
        let kernel = json_of(&body);
        assert_eq!(
            kernel["q"].as_i64().unwrap() + 1,
            seen.end_q() as i64,
            "the client is at the kernel's quantum"
        );
        let (bids, asks) = rebuild_book(&raw);
        assert!(bids.len() > 10 && asks.len() > 10);
        assert_eq!(bids, levels(&kernel["bids"]), "bids at q {}", kernel["q"]);
        assert_eq!(asks, levels(&kernel["asks"]), "asks at q {}", kernel["q"]);
    }
    drop(ws);
    let del = format!("/api/sessions/{id}");
    let _ = tokio::task::spawn_blocking(move || http(addr, "DELETE", &del, None, &[])).await;
    drop(srv);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn foreign_hosts_and_origins_are_refused_and_a_resubscription_repeats_no_event() {
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    let dir = common::tmp("e2e-origin");
    settings(&dir, "");
    let srv = tokio::task::spawn_blocking({
        let dir = dir.clone();
        move || serve(&dir, &[])
    })
    .await
    .unwrap();
    let addr = srv.addr;
    let port = addr.port();
    let ask = |method: &'static str, path: &'static str, body: Option<Value>, headers: Vec<(String, String)>| {
        tokio::task::spawn_blocking(move || {
            let h: Vec<(&str, &str)> = headers.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
            http(addr, method, path, body.as_ref(), &h).0
        })
    };
    let h = |k: &str, v: String| vec![(k.to_string(), v)];

    // Host: only this server on a loopback name
    assert_eq!(ask("GET", "/api/meta", None, vec![]).await.unwrap(), 200);
    for host in [
        format!("localhost:{port}"),
        format!("[::1]:{port}"),
        format!("LOCALHOST:{port}"),
    ] {
        assert_eq!(
            ask("GET", "/api/meta", None, h("Host", host.clone())).await.unwrap(),
            200,
            "{host}"
        );
    }
    for host in [
        "attacker.example".to_string(),
        format!("attacker.example:{port}"),
        format!("127.0.0.1:{}", port.wrapping_add(1)),
        "127.0.0.1".to_string(),
    ] {
        assert_eq!(
            ask("GET", "/api/meta", None, h("Host", host.clone())).await.unwrap(),
            403,
            "{host}"
        );
        assert_eq!(
            ask("GET", "/", None, h("Host", host.clone())).await.unwrap(),
            403,
            "{host}"
        );
    }
    // Origin: when there is one, the server's own
    let evil = h("Origin", "http://evil.example".into());
    assert_eq!(ask("GET", "/api/meta", None, evil.clone()).await.unwrap(), 403);
    assert_eq!(
        ask("GET", "/api/sessions", None, h("Origin", "null".into()))
            .await
            .unwrap(),
        403
    );
    let req = json!({"preset": "sintetico", "duration_s": 60, "warmup_s": 3, "paused": true});
    assert_eq!(
        ask("POST", "/api/sessions", Some(req.clone()), evil.clone())
            .await
            .unwrap(),
        403
    );
    assert_eq!(
        ask("GET", "/api/meta", None, h("Origin", format!("http://{addr}")))
            .await
            .unwrap(),
        200
    );
    // a POST that is not JSON, as a cross-site form would send it
    let form = vec![
        ("Content-Type".to_string(), "text/plain".to_string()),
        ("Content-Length".to_string(), "0".to_string()),
    ];
    assert_eq!(ask("POST", "/api/sessions", None, form).await.unwrap(), 415);
    assert_eq!(
        ask("GET", "/api/sessions", None, vec![]).await.unwrap(),
        200,
        "nothing was created"
    );
    let (st, _, body) = tokio::task::spawn_blocking({
        let req = req.clone();
        move || {
            http(
                addr,
                "POST",
                "/api/sessions",
                Some(&req),
                &[("Origin", &format!("http://{addr}"))],
            )
        }
    })
    .await
    .unwrap();
    assert_eq!(st, 201, "{}", String::from_utf8_lossy(&body));
    let id = json_of(&body)["id"].as_str().unwrap().to_string();
    let list = move || http(addr, "GET", "/api/sessions", None, &[]);
    let until = Instant::now() + Duration::from_secs(60);
    while json_of(&tokio::task::spawn_blocking(list).await.unwrap().2)[0]["state"] != "paused" {
        assert!(Instant::now() < until, "the warm-up ends");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }

    // the WebSocket: a foreign Origin or Host gets 403 at the handshake
    let url = format!("ws://{addr}/ws/sessions/{id}");
    for (k, v) in [
        ("Origin", "http://evil.example".to_string()),
        ("Host", "attacker.example".to_string()),
    ] {
        let mut request = url.as_str().into_client_request().unwrap();
        request.headers_mut().insert(k, v.parse().unwrap());
        match tokio_tungstenite::connect_async(request).await {
            Err(tokio_tungstenite::tungstenite::Error::Http(r)) => assert_eq!(r.status(), 403, "{k}: {v}"),
            other => panic!("{k}: {v}: the handshake went through ({:?})", other.map(|_| ())),
        }
    }
    let mut request = url.as_str().into_client_request().unwrap();
    request
        .headers_mut()
        .insert("Origin", format!("http://{addr}").parse().unwrap());
    let (mut ws, _) = tokio_tungstenite::connect_async(request).await.unwrap();

    // a refused action, three quanta, and a resubscription from where the client is: the action event
    // comes once
    let mut seen = Seen::default();
    read_for(&mut ws, &mut seen, Duration::from_millis(800)).await;
    send(
        &mut ws,
        json!({"id": 1, "op": "inject", "action": {"kind": "large_order", "seat": 9, "side": 1, "qty": 5}}),
    )
    .await;
    assert_eq!(read_until_ack(&mut ws, &mut seen, 1).await["ok"], false);
    send(&mut ws, json!({"id": 2, "op": "step", "quanta": 3})).await;
    assert_eq!(read_until_ack(&mut ws, &mut seen, 2).await["ok"], true);
    read_for(&mut ws, &mut seen, Duration::from_millis(500)).await;
    let actions = |seen: &Seen| seen.events.iter().filter(|e| e["kind"] == "action").count();
    assert_eq!(actions(&seen), 1);
    let statuses = seen.events.iter().filter(|e| e["kind"] == "status").count();
    let frames = seen.frames.len();
    send(&mut ws, json!({"id": 3, "op": "subscribe", "from_q": seen.end_q()})).await;
    read_for(&mut ws, &mut seen, Duration::from_millis(1000)).await;
    assert!(seen.frames.len() > frames, "the history from the chunk comes again");
    assert_eq!(actions(&seen), 1, "the action event is not repeated");
    assert_eq!(
        seen.events.iter().filter(|e| e["kind"] == "status").count(),
        statuses,
        "nor the status events before the resubscription"
    );
    drop(ws);
    let del = format!("/api/sessions/{id}");
    let _ = tokio::task::spawn_blocking(move || http(addr, "DELETE", &del, None, &[])).await;
    drop(srv);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_laboratory_over_the_wire_twin_three_injections_save_and_verify() {
    let dir = common::tmp("e2e-lab");
    settings(&dir, "");
    let srv = tokio::task::spawn_blocking({
        let dir = dir.clone();
        move || serve(&dir, &[])
    })
    .await
    .unwrap();
    let addr = srv.addr;
    let call = |method: &'static str, path: String, body: Option<Value>| {
        tokio::task::spawn_blocking(move || {
            let (st, _, b) = http(addr, method, &path, body.as_ref(), &[]);
            (st, json_of(&b))
        })
    };
    // the catalogue and the dry check
    let (st, meta) = call("GET", "/api/meta".into(), None).await.unwrap();
    assert_eq!(st, 200);
    assert!(meta["params"]["sintetico"].as_array().unwrap().len() > 30);
    assert!(meta["limits"]["inject"]["perp_shock"]["bp_abs"].is_array());
    let bad = json!({"preset": "sintetico", "overrides": {"mm.gain_fast": 2, "population.arb": 3}});
    let (st, v) = call("POST", "/api/validate".into(), Some(bad)).await.unwrap();
    assert_eq!((st, v["ok"].clone()), (200, json!(false)));
    assert_eq!(v["errors"].as_array().unwrap().len(), 2, "{v}");
    let bad = json!({"preset": "sintetico", "duration_s": 20, "overrides": {"mm.gain_fast": 2}});
    let (st, v) = call("POST", "/api/sessions".into(), Some(bad)).await.unwrap();
    assert_eq!((st, v["code"].clone()), (400, json!("invalid_overrides")), "{v}");

    // a pure session, paused
    let req = json!({"preset": "sintetico", "duration_s": 20, "warmup_s": 0, "seats": 0, "paused": true,
                     "overrides": {"mm.d_ticks": 150}});
    let (st, s) = call("POST", "/api/sessions".into(), Some(req)).await.unwrap();
    assert_eq!(st, 201, "{s}");
    let id = s["id"].as_str().unwrap().to_string();
    let mut ws = connect(addr, &format!("/ws/sessions/{id}")).await;
    let mut seen = Seen::default();
    read_for(&mut ws, &mut seen, Duration::from_millis(300)).await;
    send(&mut ws, json!({"id": 1, "op": "step", "quanta": 20})).await;
    assert_eq!(read_until_ack(&mut ws, &mut seen, 1).await["ok"], true);
    send(&mut ws, json!({"id": 2, "op": "fork", "on": true})).await;
    assert_eq!(read_until_ack(&mut ws, &mut seen, 2).await["ok"], true);
    // the first order: rebuilt with a seat, swapped, applied to A
    send(
        &mut ws,
        json!({"id": 3, "op": "inject", "action": {"kind": "large_order", "seat": 0, "side": 1, "qty": 300000}}),
    )
    .await;
    assert_eq!(read_until_ack(&mut ws, &mut seen, 3).await["ok"], true);
    assert!(seen.events.iter().any(|e| e["kind"] == "swap" && e["feed"] == 1));
    assert!(seen
        .events
        .iter()
        .any(|e| e["kind"] == "status" && e["state"] == "materialising"));
    let hello = seen.hello.clone().unwrap();
    assert_eq!(hello["session"]["feeds"].as_array().unwrap().len(), 2);
    assert_eq!(hello["session"]["spec"]["seats"].as_array().unwrap().len(), 1);
    send(
        &mut ws,
        json!({"id": 4, "op": "inject", "action": {"kind": "perp_shock", "bp": 30, "duration_ns": 5_000_000_000i64}}),
    )
    .await;
    let a = read_until_ack(&mut ws, &mut seen, 4).await;
    assert_eq!(a["ok"], true, "{a}");
    assert!(
        a["data"]["at_ns"].as_i64().unwrap() >= 2_000_000_000,
        "the instant the shock took: {a}"
    );
    send(&mut ws, json!({"id": 5, "op": "inject", "action": {"kind": "liquidity_withdrawal", "fraction": 0.5, "duration_ns": 2_000_000_000i64}})).await;
    assert_eq!(read_until_ack(&mut ws, &mut seen, 5).await["ok"], true);
    // a held order, withdrawn; a refusal with its code and data
    send(&mut ws, json!({"id": 6, "op": "inject", "action": {"kind": "large_order", "seat": 0, "side": -1, "qty": 100000, "at_ns": 15_000_000_000i64}})).await;
    let a = read_until_ack(&mut ws, &mut seen, 6).await;
    assert_eq!(a["data"], json!({"scheduled": true, "at_ns": 15_000_000_000i64}), "{a}");
    send(
        &mut ws,
        json!({"id": 7, "op": "unschedule", "at_ns": 15_000_000_000i64, "kind": "large_order"}),
    )
    .await;
    assert_eq!(read_until_ack(&mut ws, &mut seen, 7).await["ok"], true);
    send(&mut ws, json!({"id": 8, "op": "inject", "action": {"kind": "liquidity_withdrawal", "fraction": 3, "duration_ns": 2_000_000_000i64}})).await;
    let a = read_until_ack(&mut ws, &mut seen, 8).await;
    assert_eq!(
        (a["code"].clone(), a["data"]["field"].clone()),
        (json!("out_of_range"), json!("fraction")),
        "{a}"
    );
    send(&mut ws, json!({"id": 9, "op": "subscribe", "from_q": 0, "feeds": [1]})).await;
    assert_eq!(read_until_ack(&mut ws, &mut seen, 9).await["ok"], true);
    // another seed, the rest of the specification kept
    send(&mut ws, json!({"id": 12, "op": "respec", "seed": 5})).await;
    let a = read_until_ack(&mut ws, &mut seen, 12).await;
    assert_eq!(a["ok"], true, "{a}");
    let spec = &seen.hello.as_ref().unwrap()["session"]["spec"];
    assert_eq!(
        (spec["seed"].clone(), spec["overrides"].clone()),
        (json!(5), json!({"mm.d_ticks": 150}))
    );
    // to the horizon, then saved and replayed from the file
    send(&mut ws, json!({"id": 10, "op": "speed", "x": 0})).await;
    send(&mut ws, json!({"id": 11, "op": "play"})).await;
    let until = Instant::now() + Duration::from_secs(120);
    while !seen.events.iter().any(|e| e["kind"] == "verify") && Instant::now() < until {
        read_for(&mut ws, &mut seen, Duration::from_millis(200)).await;
    }
    let verify = seen
        .events
        .iter()
        .find(|e| e["kind"] == "verify")
        .cloned()
        .expect("finished");
    assert!(verify["twin"]["log_hash"].is_string(), "{verify}");
    let (st, saved) = call("POST", format!("/api/sessions/{id}/save"), Some(json!({"name": "lab"})))
        .await
        .unwrap();
    assert_eq!(st, 200, "{saved}");
    let file = dir.join("library").join(saved["name"].as_str().unwrap());
    // the list of sessions carries the action log the recording does, with its injections as the row has them
    let log = marketlab_dash::recording::read_header(&file).unwrap()["hello"]["session"]["spec"]["actions"].clone();
    assert!(log.as_array().is_some_and(|a| !a.is_empty()), "{log}");
    let (st, list) = call("GET", "/api/sessions".into(), None).await.unwrap();
    assert_eq!(st, 200);
    let live = list
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["id"] == id.as_str())
        .unwrap();
    assert_eq!(live["spec"]["actions"], log);
    assert_eq!(live["injections"], saved["injections"]);
    assert_eq!(saved["verification"]["state"], "unverified", "{saved}");
    let out = Command::new(env!("CARGO_BIN_EXE_marketlab-dash"))
        .args(["verify", "--recording"])
        .arg(&file)
        .arg("--data")
        .arg(dir.join("dashboard.toml"))
        .output()
        .unwrap();
    let text = String::from_utf8_lossy(&out.stdout);
    assert!(out.status.success(), "{text}{}", String::from_utf8_lossy(&out.stderr));
    // six hashes, the accepted action events against the log, and the verdict
    assert_eq!(text.matches(" OK").count(), 8, "{text}");
    assert!(text.contains("feed 0 actions    recorded 3  obtained 3  OK"), "{text}");
    drop(srv);
    let _ = std::fs::remove_dir_all(&dir);
}
