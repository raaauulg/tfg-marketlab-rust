//! The library of recordings (protocol §7): its rows, imports, renames and removals, the verification of a
//! recording in the background, sessions opened from a recording, the offline server and the static site.

mod common;

use common::{synthetic, tmp};
use marketlab_dash::cli::record_engine;
use marketlab_dash::engine::{Engine, EngineConfig};
use marketlab_dash::library::{self, Library};
use marketlab_dash::recording;
use marketlab_dash::server::{router, App, ServeOptions};
use marketlab_dash::settings::Settings;
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

const SECOND: i64 = 1_000_000_000;

/// A server in this process, on its own runtime, stopped when dropped.
struct Srv {
    addr: SocketAddr,
    app: Arc<App>,
    rt: Option<tokio::runtime::Runtime>,
}

impl Drop for Srv {
    fn drop(&mut self) {
        self.app.close_all();
        self.app.library().wait_idle(Duration::from_secs(60));
        if let Some(rt) = self.rt.take() {
            rt.shutdown_background();
        }
    }
}

fn settings(dir: &Path, max_import_mib: u64) -> Settings {
    Settings {
        state_dir: dir.join("live"),
        library_dir: dir.join("library"),
        max_import_mib,
        ..Settings::default()
    }
}

fn start(dir: &Path, offline: bool, max_import_mib: u64) -> Srv {
    let opts = ServeOptions {
        addr: "127.0.0.1:0".parse().unwrap(),
        web_dir: None,
        offline,
        max_live: 1,
        allow_remote: false,
        debug_api: false,
        allow_origins: Vec::new(),
    };
    let app = Arc::new(App::new(settings(dir, max_import_mib), opts));
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .unwrap();
    let listener = rt.block_on(tokio::net::TcpListener::bind("127.0.0.1:0")).unwrap();
    let addr = listener.local_addr().unwrap();
    app.set_port(addr.port());
    let routes = router(app.clone());
    rt.spawn(async move { axum::serve(listener, routes).await });
    Srv {
        addr,
        app,
        rt: Some(rt),
    }
}

/// A minimal HTTP/1.1 exchange: `(status, body)`.
fn http(addr: SocketAddr, method: &str, path: &str, body: Option<(&str, &[u8])>) -> (u16, Vec<u8>) {
    let mut s = TcpStream::connect(addr).unwrap();
    s.set_read_timeout(Some(Duration::from_secs(120))).unwrap();
    let mut req = format!("{method} {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n");
    if let Some((kind, b)) = body {
        req.push_str(&format!("Content-Type: {kind}\r\nContent-Length: {}\r\n", b.len()));
    }
    req.push_str("\r\n");
    s.write_all(req.as_bytes()).unwrap();
    if let Some((_, b)) = body {
        // a server that answers before the whole body is read (413) may close early
        let _ = s.write_all(b);
    }
    let mut raw = Vec::new();
    let _ = s.read_to_end(&mut raw);
    let split = raw.windows(4).position(|w| w == b"\r\n\r\n").expect("a response head");
    let head = String::from_utf8_lossy(&raw[..split]).into_owned();
    let mut out = raw[split + 4..].to_vec();
    if head.to_ascii_lowercase().contains("transfer-encoding: chunked") {
        out = dechunk(&out);
    }
    (head.split_whitespace().nth(1).unwrap().parse().unwrap(), out)
}

/// A `POST` of an import that declares `length` bytes and sends none: what the server answers at once.
fn declared_only(addr: SocketAddr, path: &str, length: usize) -> (u16, Value) {
    let mut s = TcpStream::connect(addr).unwrap();
    s.set_read_timeout(Some(Duration::from_secs(60))).unwrap();
    let req = format!(
        "POST {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\nContent-Type: application/octet-stream\r\nContent-Length: {length}\r\n\r\n"
    );
    s.write_all(req.as_bytes()).unwrap();
    let mut raw = Vec::new();
    let _ = s.read_to_end(&mut raw);
    let split = raw.windows(4).position(|w| w == b"\r\n\r\n").expect("a response head");
    let head = String::from_utf8_lossy(&raw[..split]).into_owned();
    let mut body = raw[split + 4..].to_vec();
    if head.to_ascii_lowercase().contains("transfer-encoding: chunked") {
        body = dechunk(&body);
    }
    (head.split_whitespace().nth(1).unwrap().parse().unwrap(), json_of(&body))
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

fn get(addr: SocketAddr, path: &str) -> (u16, Value) {
    let (st, b) = http(addr, "GET", path, None);
    (st, if b.is_empty() { Value::Null } else { json_of(&b) })
}

fn send_json(addr: SocketAddr, method: &str, path: &str, body: &Value) -> (u16, Value) {
    let text = body.to_string();
    let (st, b) = http(addr, method, path, Some(("application/json", text.as_bytes())));
    (st, if b.is_empty() { Value::Null } else { json_of(&b) })
}

fn import(addr: SocketAddr, query: &str, bytes: &[u8]) -> (u16, Value) {
    let (st, b) = http(
        addr,
        "POST",
        &format!("/api/recordings?{query}"),
        Some(("application/octet-stream", bytes)),
    );
    (st, if b.is_empty() { Value::Null } else { json_of(&b) })
}

/// The synthetic session of `seconds`, seed 3, with one seat and an order bought at 1 s: a recording with a
/// desk and an action log.
fn with_desk(out: &Path, seconds: f64) {
    let desc = synthetic(seconds, 3, 1);
    let mut e = Engine::build(&desc, &common::deps(), EngineConfig::default()).unwrap();
    for _ in 0..10 {
        e.step().unwrap();
    }
    e.inject(&json!({"kind": "large_order", "seat": 0, "side": 1, "qty": 100_000}))
        .unwrap();
    let mut log: VecDeque<Value> = e.actions().iter().cloned().collect();
    record_engine(&desc, &mut log, out, &common::deps()).unwrap();
}

/// The reference run of the synthetic perpetual: 2 s, seed 1, no seats.
fn reference(out: &Path) {
    record_engine(&synthetic(2.0, 1, 0), &mut VecDeque::new(), out, &common::deps()).unwrap();
}

/// A copy of `from` whose header is changed by `edit` (the chunks are the same bytes).
fn with_header(from: &Path, to: &Path, edit: impl FnOnce(&mut Value)) {
    let bytes = std::fs::read(from).unwrap();
    let (mut header, start) = recording::parse_header(&bytes).unwrap();
    edit(&mut header);
    recording::write_file(to, &header, &[&bytes[start..]]).unwrap();
}

fn real_fixture() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../protocol/fixtures/real/real-600s-3s.mlrec")
}

/// A library with one recording of each kind and an unreadable file.
fn library_of_each(lib: &Path) {
    std::fs::create_dir_all(lib).unwrap();
    with_desk(&lib.join("desk.mlrec"), 3.0);
    reference(&lib.join("reference.mlrec"));
    std::fs::copy(real_fixture(), lib.join("real.mlrec")).unwrap();
    with_header(&lib.join("reference.mlrec"), &lib.join("compare.mlrec"), |h| {
        h["hello"]["session"]["compare"] = json!({"from_ns": 0, "to_ns": 2 * SECOND});
        let mut real = h["hello"]["session"]["feeds"][0].clone();
        real["feed"] = json!(1);
        real["source"] = json!("real");
        h["hello"]["session"]["feeds"].as_array_mut().unwrap().push(real);
    });
    std::fs::write(lib.join("broken.mlrec"), b"MLREC1\nnot a header").unwrap();
}

fn by_name(rows: &Value) -> std::collections::BTreeMap<String, Value> {
    rows.as_array()
        .unwrap()
        .iter()
        .map(|r| (r["name"].as_str().unwrap().to_string(), r.clone()))
        .collect()
}

fn wait_verified(addr: SocketAddr, name: &str) -> Value {
    let began = Instant::now();
    loop {
        let (st, row) = get(addr, &format!("/api/recordings/{name}/info"));
        assert_eq!(st, 200, "{row}");
        if row["verification"]["state"] != "running" {
            return row;
        }
        assert!(
            began.elapsed() < Duration::from_secs(300),
            "the verification of {name} did not end"
        );
        std::thread::sleep(Duration::from_millis(100));
    }
}

#[test]
fn every_fixture_recording_reads_whole_and_has_a_row() {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../protocol/fixtures");
    let mut stack = vec![root];
    let mut n = 0;
    while let Some(d) = stack.pop() {
        for e in std::fs::read_dir(&d).unwrap().flatten() {
            let p = e.path();
            if p.is_dir() {
                stack.push(p);
            } else if p.extension().is_some_and(|x| x == "mlrec") {
                let c = recording::check_file(&p).unwrap_or_else(|e| panic!("{}: {e:#}", p.display()));
                assert!(c.chunks > 0 && c.messages > 0, "{}", p.display());
                let s = library::summary(&p, None).unwrap_or_else(|e| panic!("{}: {e:#}", p.display()));
                assert!(s["source"].is_string(), "{}", p.display());
                n += 1;
            }
        }
    }
    assert!(n >= 7, "{n} recordings among the fixtures");
}

#[test]
fn the_rows_say_what_the_sessions_screen_shows_and_a_broken_file_is_a_row_with_an_error() {
    let dir = tmp("lib-rows");
    library_of_each(&dir.join("library"));
    let srv = start(&dir, false, 64);
    let (st, rows) = get(srv.addr, "/api/recordings");
    assert_eq!(st, 200);
    let rows = by_name(&rows);
    assert_eq!(
        rows.keys().cloned().collect::<Vec<_>>(),
        [
            "broken.mlrec",
            "compare.mlrec",
            "desk.mlrec",
            "real.mlrec",
            "reference.mlrec"
        ]
    );
    // the broken file: a row with its error
    let b = &rows["broken.mlrec"];
    assert!(b["error"].as_str().is_some_and(|e| !e.is_empty()), "{b}");
    assert_eq!(
        b["verification"],
        json!({"state": "not_applicable", "reason": "unreadable"})
    );
    // the reference run
    let r = &rows["reference.mlrec"];
    assert_eq!(r["source"], "sim");
    assert_eq!(r["model"], "c99h1");
    assert_eq!(r["experimental"], false);
    assert_eq!(r["preset"], "sintetico");
    assert_eq!(r["window"], "synthetic");
    assert_eq!(r["reference_tape"], "synthetic");
    assert_eq!(r["seed"], 1);
    assert_eq!(r["horizon_ns"], 2 * SECOND);
    assert_eq!(r["recorded_ns"], 2 * SECOND);
    assert_eq!(r["desk"], Value::Null);
    assert_eq!(r["params"], json!([]));
    assert_eq!(r["injections"], json!([]));
    assert_eq!(r["hashes"]["final"], true);
    assert_eq!(
        r["hashes"]["log_hash"],
        "891287889f4230c360e6223b104f2ca94a286a22cd28bdccdab8538a554167f7"
    );
    assert_eq!(r["verification"], json!({"state": "unverified"}));
    assert_eq!(r["url"], "/api/recordings/reference.mlrec");
    assert_eq!(r["description"], Value::Null);
    // the session with a desk and an order
    let d = &rows["desk.mlrec"];
    assert_eq!(d["desk"]["seats"], 1);
    assert_eq!(d["desk"]["inbound_ns"], 2_000_000);
    assert_eq!(d["injections"].as_array().unwrap().len(), 1);
    let order = &d["injections"][0];
    assert_eq!(order["kind"], "large_order");
    assert_eq!(order["t_ns"], SECOND);
    assert_eq!(order["side"], 1);
    assert_eq!(order["qty_lots"], 100_000);
    assert_eq!(order["qty_base"], 1.0);
    // the real tape and the comparison
    let real = &rows["real.mlrec"];
    assert_eq!(real["source"], "real");
    assert_eq!(real["seed"], Value::Null);
    assert_eq!(real["hashes"], Value::Null);
    assert_eq!(real["span"]["from_ns"], 600 * SECOND);
    assert_eq!(
        real["verification"],
        json!({"state": "not_applicable", "reason": "real"})
    );
    let cmp = &rows["compare.mlrec"];
    assert_eq!(cmp["source"], "compare");
    assert_eq!(cmp["compare"], json!({"from_ns": 0, "to_ns": 2 * SECOND}));
    assert_eq!(cmp["verification"]["state"], "not_applicable");
    // one row by its name
    let (st, one) = get(srv.addr, "/api/recordings/desk.mlrec/info");
    assert_eq!(st, 200);
    assert_eq!(one, rows["desk.mlrec"]);
    assert_eq!(get(srv.addr, "/api/recordings/none.mlrec/info").1["code"], "not_found");
    drop(srv);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn an_import_is_read_whole_before_it_is_accepted_and_never_written_outside_the_library() {
    let dir = tmp("lib-import");
    let src = dir.join("src");
    std::fs::create_dir_all(&src).unwrap();
    reference(&src.join("ok.mlrec"));
    let good = std::fs::read(src.join("ok.mlrec")).unwrap();
    let srv = start(&dir, false, 1);
    let (st, row) = import(srv.addr, "name=imported&description=sin%20cambios", &good);
    assert_eq!(st, 201, "{row}");
    assert_eq!(row["name"], "imported.mlrec");
    assert_eq!(row["description"], "sin cambios");
    assert_eq!(
        std::fs::read(dir.join("library/imported.mlrec")).unwrap(),
        good,
        "the bytes as sent"
    );
    // the name is taken, unless overwrite
    let (st, e) = import(srv.addr, "name=imported.mlrec", &good);
    assert_eq!((st, e["code"].as_str()), (409, Some("exists")));
    let (st, row) = import(srv.addr, "name=imported.mlrec&overwrite=true", &good);
    assert_eq!(st, 201);
    assert_eq!(
        row["description"],
        Value::Null,
        "an overwritten recording starts afresh"
    );
    // a truncated file, a file that is not a recording, an empty one
    let (st, e) = import(srv.addr, "name=cut", &good[..good.len() - 50]);
    assert_eq!((st, e["code"].as_str()), (422, Some("unreadable")), "{e}");
    let (st, e) = import(srv.addr, "name=junk", b"MLREC1\n\x05\x00\x00\x00{\"a\":");
    assert_eq!((st, e["code"].as_str()), (422, Some("unreadable")));
    let (st, e) = import(srv.addr, "name=empty", b"");
    assert_eq!((st, e["code"].as_str()), (422, Some("unreadable")));
    // a damaged chunk
    let mut bad = good.clone();
    let n = bad.len();
    bad[n - 30] ^= 0xff;
    let (st, e) = import(srv.addr, "name=damaged", &bad);
    assert_eq!((st, e["code"].as_str()), (422, Some("unreadable")));
    // too large (the limit is 1 MiB here): told from the declared length, before any byte is sent
    let (st, e) = declared_only(srv.addr, "/api/recordings?name=huge", 3 << 19);
    assert_eq!((st, e["code"].as_str()), (413, Some("too_large")));
    assert_eq!(e["data"]["max_bytes"], 1 << 20);
    // names that are not names of the library
    for q in [
        "name=..%2Fescape",
        "name=a%2Fb",
        "name=.hidden",
        "name=x%20y",
        "name=",
        "description=x",
    ] {
        let (st, e) = import(srv.addr, q, &good);
        assert_eq!((st, e["code"].as_str()), (400, Some("bad_name")), "{q}: {e}");
    }
    // the bytes of an import, as JSON: refused
    let (st, _) = http(
        srv.addr,
        "POST",
        "/api/recordings?name=j",
        Some(("application/json", &good)),
    );
    assert_eq!(st, 415);
    // nothing but the accepted recording in the library, nothing next to it
    let mut names: Vec<String> = std::fs::read_dir(dir.join("library"))
        .unwrap()
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    assert_eq!(names, ["imported.mlrec"]);
    let mut top: Vec<String> = std::fs::read_dir(&dir)
        .unwrap()
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    top.sort();
    assert_eq!(top, ["library", "src"]);
    drop(srv);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_recording_is_renamed_described_and_removed() {
    let dir = tmp("lib-manage");
    let lib = dir.join("library");
    std::fs::create_dir_all(&lib).unwrap();
    reference(&lib.join("a.mlrec"));
    reference(&lib.join("b.mlrec"));
    let srv = start(&dir, false, 64);
    let (st, row) = send_json(
        srv.addr,
        "PATCH",
        "/api/recordings/a.mlrec",
        &json!({"name": "renamed", "description": "Referencia v1.0"}),
    );
    assert_eq!(st, 200, "{row}");
    assert_eq!(row["name"], "renamed.mlrec");
    assert_eq!(row["description"], "Referencia v1.0");
    assert!(lib.join("renamed.mlrec.meta.json").is_file() && !lib.join("a.mlrec").exists());
    assert_eq!(get(srv.addr, "/api/recordings/a.mlrec/info").0, 404);
    // the description alone, then cleared
    let (_, row) = send_json(
        srv.addr,
        "PATCH",
        "/api/recordings/renamed.mlrec",
        &json!({"description": "otra"}),
    );
    assert_eq!(
        (row["name"].as_str(), row["description"].as_str()),
        (Some("renamed.mlrec"), Some("otra"))
    );
    let (_, row) = send_json(
        srv.addr,
        "PATCH",
        "/api/recordings/renamed.mlrec",
        &json!({"description": null}),
    );
    assert_eq!(row["description"], Value::Null);
    assert!(
        !lib.join("renamed.mlrec.meta.json").exists(),
        "an empty side file is removed"
    );
    // refused: a name taken, a name that is not one, an unknown field, an unknown recording
    let cases = [
        ("renamed.mlrec", json!({"name": "b.mlrec"}), 409, "exists"),
        ("renamed.mlrec", json!({"name": "../b"}), 400, "bad_name"),
        ("renamed.mlrec", json!({"title": "x"}), 400, "bad_request"),
        ("none.mlrec", json!({"description": "x"}), 404, "not_found"),
    ];
    for (name, body, status, code) in cases {
        let (st, e) = send_json(srv.addr, "PATCH", &format!("/api/recordings/{name}"), &body);
        assert_eq!((st, e["code"].as_str()), (status, Some(code)), "{body}");
    }
    // removed, with its side file
    send_json(
        srv.addr,
        "PATCH",
        "/api/recordings/b.mlrec",
        &json!({"description": "x"}),
    );
    assert!(lib.join("b.mlrec.meta.json").is_file());
    assert_eq!(http(srv.addr, "DELETE", "/api/recordings/b.mlrec", None).0, 204);
    assert!(!lib.join("b.mlrec").exists() && !lib.join("b.mlrec.meta.json").exists());
    let (st, e) = http(srv.addr, "DELETE", "/api/recordings/b.mlrec", None);
    assert_eq!((st, json_of(&e)["code"].clone()), (404, json!("not_found")));
    assert_eq!(get(srv.addr, "/api/recordings").1.as_array().unwrap().len(), 1);
    drop(srv);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn verification_runs_one_at_a_time_and_says_reproducible_identical_or_mismatch() {
    let dir = tmp("lib-verify");
    let lib = dir.join("library");
    library_of_each(&lib);
    with_header(&lib.join("desk.mlrec"), &lib.join("tampered.mlrec"), |h| {
        h["hello"]["session"]["spec"]["seed"] = json!(4);
    });
    // one at a time, in the library itself (no request in between)
    {
        let l = Arc::new(Library::new(&lib));
        let presets = common::presets().clone();
        l.start_verify("desk.mlrec", presets.clone(), common::deps()).unwrap();
        let busy = l.start_verify("reference.mlrec", presets, common::deps()).unwrap_err();
        assert_eq!((busy.status, busy.code), (409, "busy"));
        assert_eq!(busy.data, Some(json!({"name": "desk.mlrec"})));
        assert_eq!(l.delete("desk.mlrec").unwrap_err().code, "busy");
        assert!(l.wait_idle(Duration::from_secs(300)));
    }
    let srv = start(&dir, false, 64);
    // verified above: the outcome is in its side file
    let (_, desk) = get(srv.addr, "/api/recordings/desk.mlrec/info");
    assert_eq!(desk["verification"]["state"], "reproducible", "{desk}");
    // the reference run of the synthetic perpetual
    let (st, row) = send_json(srv.addr, "POST", "/api/recordings/reference.mlrec/verify", &json!({}));
    assert_eq!(st, 202, "{row}");
    assert_eq!(row["verification"]["state"], "running");
    let row = wait_verified(srv.addr, "reference.mlrec");
    assert_eq!(
        row["verification"]["state"], "identical_reference",
        "{}",
        row["verification"]
    );
    assert_eq!(row["verification"]["reference"], "c99h1-synthetic-2s-seed1");
    // a recording whose specification does not give its hashes
    send_json(srv.addr, "POST", "/api/recordings/tampered.mlrec/verify", &json!({}));
    let row = wait_verified(srv.addr, "tampered.mlrec");
    assert_eq!(row["verification"]["state"], "mismatch", "{}", row["verification"]);
    assert!(row["verification"]["rows"]
        .as_array()
        .is_some_and(|r| r.iter().any(|x| x["ok"] == false)));
    // nothing to replay
    for (name, code) in [
        ("real.mlrec", "not_applicable"),
        ("compare.mlrec", "not_applicable"),
        ("none.mlrec", "not_found"),
    ] {
        let (_, e) = send_json(srv.addr, "POST", &format!("/api/recordings/{name}/verify"), &json!({}));
        assert_eq!(e["code"], code, "{name}");
    }
    // a file that changed since it was verified is unverified again
    let path = lib.join("reference.mlrec");
    let bytes = std::fs::read(&path).unwrap();
    let mut tail = bytes.clone();
    tail.extend_from_slice(b"\0");
    std::fs::write(&path, &tail).unwrap();
    assert_eq!(
        get(srv.addr, "/api/recordings/reference.mlrec/info").1["verification"]["state"],
        "unverified"
    );
    drop(srv);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_simulated_recording_opens_as_a_live_session_and_the_others_are_refused() {
    let dir = tmp("lib-open");
    library_of_each(&dir.join("library"));
    let srv = start(&dir, false, 64);
    let (st, s) = send_json(
        srv.addr,
        "POST",
        "/api/sessions",
        &json!({"from_recording": "desk.mlrec", "with_actions": true, "paused": true, "name": "copia"}),
    );
    assert_eq!(st, 201, "{s}");
    assert_eq!(s["name"], "copia");
    assert_eq!(s["preset"], "sintetico");
    assert_eq!(s["seed"], 3);
    assert_eq!(s["seats"], 1);
    assert_eq!(s["horizon_ns"], 3 * SECOND);
    let id = s["id"].as_str().unwrap().to_string();
    // saved, its recording carries the action log it was opened with, and the description of the save
    let (st, saved) = send_json(
        srv.addr,
        "POST",
        &format!("/api/sessions/{id}/save"),
        &json!({"name": "copia", "description": "abierta de desk"}),
    );
    assert_eq!(st, 200, "{saved}");
    let head = recording::read_header(&dir.join("library/copia.mlrec")).unwrap();
    assert_eq!(
        head["hello"]["session"]["spec"]["actions"].as_array().map(Vec::len),
        Some(1)
    );
    assert_eq!(head["description"], "abierta de desk");
    let (_, row) = get(srv.addr, "/api/recordings/copia.mlrec/info");
    assert_eq!(row["description"], "abierta de desk");
    assert_eq!(row["injections"].as_array().map(Vec::len), Some(1));
    assert_eq!(http(srv.addr, "DELETE", &format!("/api/sessions/{id}"), None).0, 204);
    // without its actions: the specification only
    let (st, s) = send_json(
        srv.addr,
        "POST",
        "/api/sessions",
        &json!({"from_recording": "desk", "paused": true}),
    );
    assert_eq!(st, 201, "{s}");
    assert_eq!(s["spec"]["actions"], json!([]));
    assert_eq!(s["seats"], 1);
    let id = s["id"].as_str().unwrap().to_string();
    assert_eq!(http(srv.addr, "DELETE", &format!("/api/sessions/{id}"), None).0, 204);
    // refused
    let cases = [
        (json!({"from_recording": "real.mlrec"}), 400, "not_applicable"),
        (json!({"from_recording": "compare.mlrec"}), 400, "not_applicable"),
        (json!({"from_recording": "none.mlrec"}), 404, "not_found"),
        (json!({"from_recording": "desk.mlrec", "seed": 9}), 400, "bad_request"),
        (json!({"from_recording": "../x"}), 400, "bad_name"),
    ];
    for (body, status, code) in cases {
        let (st, e) = send_json(srv.addr, "POST", "/api/sessions", &body);
        assert_eq!((st, e["code"].as_str()), (status, Some(code)), "{body}: {e}");
    }
    drop(srv);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_live_session_lists_its_actions_its_save_answers_the_row_and_the_limit_has_a_code() {
    let dir = tmp("lib-live");
    std::fs::create_dir_all(dir.join("library")).unwrap();
    with_desk(&dir.join("library/desk.mlrec"), 3.0);
    let log =
        recording::read_header(&dir.join("library/desk.mlrec")).unwrap()["hello"]["session"]["spec"]["actions"].clone();
    assert_eq!(log.as_array().map(Vec::len), Some(1), "{log}");
    let srv = start(&dir, false, 64);
    let (_, rows) = get(srv.addr, "/api/recordings");
    let injections = by_name(&rows)["desk.mlrec"]["injections"].clone();
    assert_eq!(injections[0]["kind"], "large_order", "{injections}");
    assert_eq!(injections[0]["qty_lots"], 100_000);
    assert_eq!(injections[0]["qty_base"], 1.0);
    // opened with its actions: the session lists its action log and its injections as the row does
    let (st, s) = send_json(
        srv.addr,
        "POST",
        "/api/sessions",
        &json!({"from_recording": "desk.mlrec", "with_actions": true, "paused": true}),
    );
    assert_eq!(st, 201, "{s}");
    assert_eq!(s["spec"]["actions"], log);
    assert_eq!(s["injections"], injections);
    let id = s["id"].as_str().unwrap().to_string();
    let (st, list) = get(srv.addr, "/api/sessions");
    assert_eq!(st, 200);
    assert_eq!(list[0]["id"], id.as_str());
    assert_eq!(list[0]["spec"]["actions"], log);
    assert_eq!(list[0]["injections"], injections);
    // past `max_live` (1 here): a code of its own, with the limit
    let (st, e) = send_json(srv.addr, "POST", "/api/sessions", &json!({"paused": true}));
    assert_eq!(st, 409, "{e}");
    assert_eq!(e["code"], "max_live", "{e}");
    assert_eq!(e["data"], json!({"max_live": 1, "live": 1}));
    assert!(e["error"].as_str().is_some_and(|t| t.contains("limit is 1")), "{e}");
    // saved: the answer is the row of the library (with the fields of the answer before draft 8)
    let (st, saved) = send_json(
        srv.addr,
        "POST",
        &format!("/api/sessions/{id}/save"),
        &json!({"name": "copia", "description": "guardada"}),
    );
    assert_eq!(st, 200, "{saved}");
    assert_eq!(saved["name"], "copia.mlrec");
    assert_eq!(saved["url"], "/api/recordings/copia.mlrec");
    let bytes = std::fs::metadata(dir.join("library/copia.mlrec")).unwrap().len();
    assert_eq!(saved["bytes"], bytes);
    assert_eq!(saved["description"], "guardada");
    assert_eq!(saved["source"], "sim");
    assert_eq!(saved["injections"], injections);
    // paused just after its last action, before its first block of hashes: nothing to verify yet
    assert_eq!(
        saved["verification"],
        json!({"state": "not_applicable", "reason": "no_hashes"})
    );
    let (_, row) = get(srv.addr, "/api/recordings/copia.mlrec/info");
    assert_eq!(saved, row);
    assert_eq!(http(srv.addr, "DELETE", &format!("/api/sessions/{id}"), None).0, 204);
    // created with an action log (`actions`): the same
    let (st, s) = send_json(
        srv.addr,
        "POST",
        "/api/sessions",
        &json!({"preset": "sintetico", "seed": 3, "duration_s": 3, "seats": 1, "paused": true, "actions": log}),
    );
    assert_eq!(st, 201, "{s}");
    assert_eq!(s["spec"]["actions"], log);
    assert_eq!(s["injections"], injections);
    let id = s["id"].as_str().unwrap().to_string();
    assert_eq!(http(srv.addr, "DELETE", &format!("/api/sessions/{id}"), None).0, 204);
    // and without any: empty
    let (st, s) = send_json(srv.addr, "POST", "/api/sessions", &json!({"paused": true}));
    assert_eq!(st, 201, "{s}");
    assert_eq!(s["spec"]["actions"], json!([]));
    assert_eq!(s["injections"], json!([]));
    drop(srv);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn offline_the_library_is_served_and_whatever_simulates_is_refused_with_its_code() {
    let dir = tmp("lib-offline");
    library_of_each(&dir.join("library"));
    let srv = start(&dir, true, 64);
    assert_eq!(get(srv.addr, "/api/meta").1["offline"], true);
    let refused = [
        ("/api/sessions", json!({"preset": "sintetico"})),
        ("/api/sessions", json!({"from_recording": "desk.mlrec"})),
        ("/api/validate", json!({"overrides": {}})),
        ("/api/real", json!({"window": "20260921T12Z"})),
        ("/api/sessions/s-1/save", json!({})),
        ("/api/recordings/desk.mlrec/verify", json!({})),
    ];
    for (path, body) in refused {
        let (st, e) = send_json(srv.addr, "POST", path, &body);
        assert_eq!((st, e["code"].as_str()), (403, Some("offline")), "{path}");
    }
    // the library, its downloads, its management
    let (st, rows) = get(srv.addr, "/api/recordings");
    assert_eq!(st, 200);
    assert_eq!(rows.as_array().unwrap().len(), 5);
    let (st, bytes) = http(srv.addr, "GET", "/api/recordings/desk.mlrec", None);
    assert_eq!(st, 200);
    assert_eq!(bytes, std::fs::read(dir.join("library/desk.mlrec")).unwrap());
    let good = std::fs::read(dir.join("library/reference.mlrec")).unwrap();
    assert_eq!(import(srv.addr, "name=copy", &good).0, 201);
    assert_eq!(
        send_json(
            srv.addr,
            "PATCH",
            "/api/recordings/copy.mlrec",
            &json!({"description": "x"})
        )
        .0,
        200
    );
    assert_eq!(http(srv.addr, "DELETE", "/api/recordings/copy.mlrec", None).0, 204);
    drop(srv);
    let _ = std::fs::remove_dir_all(&dir);
}

/// A file server of the simplest kind: `GET <path>` answers the file under `root`, or 404.
struct FileServer {
    addr: SocketAddr,
    stop: Arc<AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl FileServer {
    fn start(root: &Path) -> FileServer {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let (root, stop2) = (root.to_path_buf(), stop.clone());
        let thread = std::thread::spawn(move || {
            for stream in listener.incoming() {
                if stop2.load(Ordering::Relaxed) {
                    return;
                }
                let Ok(mut s) = stream else { continue };
                let mut line = String::new();
                let mut r = BufReader::new(s.try_clone().unwrap());
                let _ = r.read_line(&mut line);
                loop {
                    let mut h = String::new();
                    if r.read_line(&mut h).unwrap_or(0) == 0 || h == "\r\n" {
                        break;
                    }
                }
                let path = line.split_whitespace().nth(1).unwrap_or("/").trim_start_matches('/');
                let file = root.join(if path.is_empty() { "index.html" } else { path });
                let body = if path.contains("..") {
                    None
                } else {
                    std::fs::read(&file).ok()
                };
                let _ = match body {
                    Some(b) => s
                        .write_all(
                            format!(
                                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                                b.len()
                            )
                            .as_bytes(),
                        )
                        .and_then(|()| s.write_all(&b)),
                    None => s.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"),
                };
            }
        });
        FileServer {
            addr,
            stop,
            thread: Some(thread),
        }
    }
}

impl Drop for FileServer {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        let _ = TcpStream::connect(self.addr);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

fn export(dir: &Path, args: &[&str]) -> std::process::Output {
    std::process::Command::new(env!("CARGO_BIN_EXE_marketlab-dash"))
        .arg("export-static")
        .arg("--data")
        .arg(dir.join("dashboard.toml"))
        .args(args)
        .output()
        .unwrap()
}

#[test]
fn the_static_site_opens_with_any_file_server_and_its_index_is_the_api() {
    let dir = tmp("lib-static");
    let lib = dir.join("library");
    library_of_each(&lib);
    std::fs::write(
        dir.join("dashboard.toml"),
        format!(
            "state_dir = \"{}\"\nlibrary_dir = \"{}\"\n",
            dir.join("live").display(),
            lib.display()
        ),
    )
    .unwrap();
    let web = dir.join("web");
    std::fs::create_dir_all(web.join("assets")).unwrap();
    std::fs::write(web.join("index.html"), "<!doctype html><title>t</title>").unwrap();
    std::fs::write(web.join("assets/app.js"), "console.log(1)").unwrap();
    // a description, to see it in both
    let srv = start(&dir, false, 64);
    send_json(
        srv.addr,
        "PATCH",
        "/api/recordings/desk.mlrec",
        &json!({"description": "orden de 1 BTC"}),
    );
    let site = dir.join("site");
    let out = export(
        &dir,
        &["--out", site.to_str().unwrap(), "--all", "--web", web.to_str().unwrap()],
    );
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    let summary: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(
        summary["skipped"][0]["name"], "broken.mlrec",
        "an unreadable file is left out"
    );
    let files = FileServer::start(&site);
    let fetch = |path: &str| {
        let (st, b) = http(files.addr, "GET", path, None);
        assert_eq!(st, 200, "{path}");
        b
    };
    assert!(fetch("/").starts_with(b"<!doctype html>"));
    assert_eq!(fetch("/assets/app.js"), b"console.log(1)");
    let marker = json_of(&fetch("/static.json"));
    assert_eq!(marker["static"], true);
    assert_eq!(marker["recordings"], "recordings/index.json");
    assert_eq!(marker["count"], 4);
    let index = json_of(&fetch("/recordings/index.json"));
    // the rows of the API, with the site's urls
    let mut api = get(srv.addr, "/api/recordings").1;
    api.as_array_mut().unwrap().retain(|r| r["name"] != "broken.mlrec");
    for r in api.as_array_mut().unwrap() {
        r["url"] = json!(format!("recordings/{}", r["name"].as_str().unwrap()));
    }
    assert_eq!(index, api);
    assert_eq!(by_name(&index)["desk.mlrec"]["description"], "orden de 1 BTC");
    for r in index.as_array().unwrap() {
        let url = r["url"].as_str().unwrap();
        assert_eq!(
            fetch(&format!("/{url}")),
            std::fs::read(lib.join(r["name"].as_str().unwrap())).unwrap()
        );
    }
    drop(files);
    // only the recordings named, and nothing into a directory that is not empty
    let two = dir.join("two");
    let out = export(
        &dir,
        &[
            "--out",
            two.to_str().unwrap(),
            "--recordings",
            "desk.mlrec,real",
            "--web",
            web.to_str().unwrap(),
        ],
    );
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    let index: Value = serde_json::from_slice(&std::fs::read(two.join("recordings/index.json")).unwrap()).unwrap();
    assert_eq!(
        by_name(&index).keys().cloned().collect::<Vec<_>>(),
        ["desk.mlrec", "real.mlrec"]
    );
    let again = export(&dir, &["--out", two.to_str().unwrap(), "--web", web.to_str().unwrap()]);
    assert!(!again.status.success());
    assert!(String::from_utf8_lossy(&again.stderr).contains("not empty"));
    let missing = export(
        &dir,
        &[
            "--out",
            dir.join("three").to_str().unwrap(),
            "--recordings",
            "none",
            "--web",
            web.to_str().unwrap(),
        ],
    );
    assert!(!missing.status.success());
    assert!(
        !dir.join("three/index.html").exists(),
        "nothing is copied when a recording is missing"
    );
    drop(srv);
    let _ = std::fs::remove_dir_all(&dir);
}
