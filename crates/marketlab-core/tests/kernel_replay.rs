//! Exact verification of the Rust kernel against kernel traces recorded from the reference prototype
//! (`testdata/traces/kernel-*.jsonl.gz`): scripted agents return the
//! recorded actions, scripted samplers the recorded latencies; the resulting event log (every
//! field) and `log_hash` must be IDENTICAL to the recorded ones.

use flate2::read::GzDecoder;
use marketlab_core::kernel::*;
use marketlab_core::replay::{build_exchange, parse_order};
use marketlab_core::types::*;
use serde_json::Value;
use std::collections::HashMap;
use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::sync::Arc;

fn s(v: &Value, k: &str) -> Arc<str> {
    Arc::from(v[k].as_str().unwrap_or_else(|| panic!("{k} not a string in {v}")))
}
fn oi(v: &Value, k: &str) -> Option<i64> {
    v.get(k).and_then(|x| x.as_i64())
}

fn parse_action(a: &Value) -> Action {
    match a["a"].as_str().unwrap() {
        "Subscribe" => Action::Subscribe(Subscribe::new(
            s(a, "symbol"),
            MarketDataKind::from_name(a["kind"].as_str().unwrap()).unwrap(),
            oi(a, "interval_ms"),
        )),
        "SetTimer" => Action::SetTimer {
            timer_id: s(a, "timer_id"),
            delay_ns: a["delay_ns"].as_i64().unwrap(),
        },
        "SubmitOrder" => Action::Submit(Box::new(SubmitOrder {
            client_order_id: s(a, "client_order_id"),
            symbol: s(a, "symbol"),
            side: Side::from_name(a["side"].as_str().unwrap()).unwrap(),
            otype: OrderType::from_name(a["type"].as_str().unwrap()).unwrap(),
            quantity: a["quantity"].as_i64().unwrap(),
            price: oi(a, "price"),
            stop_price: oi(a, "stop_price"),
            time_in_force: a["time_in_force"].as_str().map(|x| TimeInForce::from_name(x).unwrap()),
            post_only: a["post_only"].as_bool().unwrap(),
            stp_mode: a["stp_mode"].as_str().map(|x| StpMode::from_name(x).unwrap()),
        })),
        "CancelOrder" => Action::Cancel {
            symbol: s(a, "symbol"),
            order_id: a["order_id"].as_i64().unwrap(),
        },
        "AmendOrder" => Action::Amend {
            symbol: s(a, "symbol"),
            order_id: a["order_id"].as_i64().unwrap(),
            new_quantity: oi(a, "new_quantity"),
            new_price: oi(a, "new_price"),
        },
        other => panic!("unknown action {other}"),
    }
}

struct Expected {
    t: i64,
    seq: i64,
    kind: String,
    s: i64,
    r: i64,
    payload: String,
}

fn run(name: &str) {
    run_with(name, None);
}

/// With `parquet_dir` the log goes to parquet chunks (no per-record comparison, hash and count only).
fn run_with(name: &str, parquet_dir: Option<PathBuf>) {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../testdata/traces")
        .join(name);
    let rdr = BufReader::new(GzDecoder::new(std::fs::File::open(&path).unwrap()));
    let mut init = Value::Null;
    let mut scripts: HashMap<i64, Vec<Vec<Action>>> = HashMap::new();
    let mut lat: HashMap<(i64, bool), Vec<(Dir, i64)>> = HashMap::new();
    let mut expected: Vec<Expected> = Vec::new();
    let mut end = Value::Null;
    for line in rdr.lines() {
        let v: Value = serde_json::from_str(&line.unwrap()).unwrap();
        match v["type"].as_str().unwrap() {
            "init" => init = v,
            "cb" => scripts
                .entry(v["agent_id"].as_i64().unwrap())
                .or_default()
                .push(v["actions"].as_array().unwrap().iter().map(parse_action).collect()),
            "lat" => lat
                .entry((v["agent_id"].as_i64().unwrap(), v["sampler"] == "reference"))
                .or_default()
                .push((
                    if v["dir"] == "inbound" {
                        Dir::Inbound
                    } else {
                        Dir::Outbound
                    },
                    v["ns"].as_i64().unwrap(),
                )),
            "log" => expected.push(Expected {
                t: v["t"].as_i64().unwrap(),
                seq: v["seq"].as_i64().unwrap(),
                kind: v["kind"].as_str().unwrap().to_string(),
                s: v["s"].as_i64().unwrap(),
                r: v["r"].as_i64().unwrap(),
                payload: v["payload_json"].as_str().unwrap().to_string(),
            }),
            "end" => end = v,
            t => panic!("unknown record type {t}"),
        }
    }

    // exchange setup: accounts and seeding, in order; balances of hosted agents are applied by host()
    let mut x = build_exchange(&init);
    let mut host_balances: HashMap<i64, (i64, i64)> = HashMap::new();
    for st in init["setup"].as_array().unwrap() {
        match st["type"].as_str().unwrap() {
            "open_account" => {
                let id = st["agent_id"].as_i64().unwrap();
                let (q, b) = (st["quote"].as_i64().unwrap(), st["base"].as_i64().unwrap());
                if st["by_host"].as_bool().unwrap() {
                    host_balances.insert(id, (q, b));
                } else {
                    x.open_account(id, q, b).unwrap();
                }
            }
            "submit" => {
                let o = parse_order(&st["order"]);
                assert_eq!(
                    x.next_order_id(),
                    o.order_id,
                    "seed order ids must follow the generator"
                );
                x.submit(o, st["event_ns"].as_i64().unwrap());
            }
            t => panic!("unknown setup {t}"),
        }
    }

    let sink = parquet_dir.clone().map_or(LogSink::Memory, LogSink::Parquet);
    let mut k = Kernel::new(x, EventLog::new(sink));
    for a in init["agents"].as_array().unwrap() {
        let id = a["agent_id"].as_i64().unwrap();
        let script = scripts.remove(&id).unwrap_or_default();
        let sampler = Sampler::Scripted(ScriptedLatency::new(lat.remove(&(id, false)).unwrap_or_default()));
        let mut cfg = HostConfig::new(sampler);
        if a["has_reference_stream"].as_bool().unwrap() {
            cfg.ref_sampler = Some(Sampler::Scripted(ScriptedLatency::new(
                lat.remove(&(id, true)).unwrap_or_default(),
            )));
        }
        let (q, b) = host_balances[&id];
        cfg.quote = q;
        cfg.base = b;
        cfg.l1_min_interval_ns = a["l1_min_interval_ns"].as_i64().unwrap();
        cfg.l1_price_changes_only = a["l1_price_changes_only"].as_bool().unwrap();
        cfg.ordered_market_data = a["ordered_market_data"].as_bool().unwrap();
        k.host(id, Agent::Scripted(ScriptedAgent::new(script)), cfg).unwrap();
    }
    for f in init["reference_feeds"].as_array().unwrap() {
        let ints = |key: &str| -> Vec<i64> { f[key].as_array().unwrap().iter().map(|x| x.as_i64().unwrap()).collect() };
        let sign: Vec<i8> = ints("sign").into_iter().map(|x| x as i8).collect();
        k.add_reference_feed(ReferenceFeed::new(
            s(f, "symbol"),
            ints("t_ns").into(),
            ints("price_ticks").into(),
            sign.into(),
        ));
    }
    if let Some(w) = init["withdrawal"].as_object() {
        k.schedule_initial_liquidity_withdrawal(
            w["at_ns"].as_i64().unwrap(),
            w["owner_id"].as_i64().unwrap(),
            w["i5_agent_id"].as_i64().unwrap(),
        )
        .unwrap();
    }

    let t0 = std::time::Instant::now();
    k.run(init["duration_ns"].as_i64().unwrap());
    eprintln!(
        "{name}: kernel.run {:?} for {} dispatched messages",
        t0.elapsed(),
        k.dispatched()
    );

    if let Some(dir) = parquet_dir {
        let sum = k.log_mut().finish().unwrap();
        assert_eq!(sum.event_count as i64, end["event_count"].as_i64().unwrap());
        assert_eq!(
            sum.log_hash,
            end["log_hash"].as_str().unwrap(),
            "{name}: log_hash (parquet sink)"
        );
        std::fs::write(
            dir.join("summary.txt"),
            format!("{} {}\n{}\n", sum.event_count, sum.log_hash, sum.chunk_files.join(",")),
        )
        .unwrap();
        return;
    }
    let got = k.log().records();
    let mut mismatches = Vec::new();
    for (i, (g, e)) in got.iter().zip(&expected).enumerate() {
        if (
            g.time_ns,
            g.seq,
            g.kind.as_str(),
            g.sender_id,
            g.recipient_id,
            g.payload_json.as_str(),
        ) != (e.t, e.seq, e.kind.as_str(), e.s, e.r, e.payload.as_str())
        {
            mismatches.push(format!(
                "#{i}: rust {g:?} vs recorded ({} {} {} {} {} {})",
                e.t, e.seq, e.kind, e.s, e.r, e.payload
            ));
            if mismatches.len() >= 5 {
                break;
            }
        }
    }
    assert!(
        mismatches.is_empty(),
        "{name}: first log mismatches:\n{}",
        mismatches.join("\n")
    );
    assert_eq!(got.len(), expected.len(), "{name}: event count");
    assert_eq!(got.len() as i64, end["event_count"].as_i64().unwrap());
    assert_eq!(
        k.log().log_hash(),
        end["log_hash"].as_str().unwrap(),
        "{name}: log_hash"
    );
}

#[test]
fn kernel_default_s3_5s() {
    run("kernel-default-s3-5s.jsonl.gz");
}

#[test]
fn kernel_conflation_s4_3s() {
    run("kernel-conflation-s4-3s.jsonl.gz");
}

/// Writes the conflation trace's log as parquet chunks into `target/tmp/kernel-parquet` and checks the
/// event count, the log hash and the chunk file names.
#[test]
fn kernel_conflation_s4_3s_parquet_chunks() {
    let dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join("kernel-parquet");
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    run_with("kernel-conflation-s4-3s.jsonl.gz", Some(dir.clone()));
    let summary = std::fs::read_to_string(dir.join("summary.txt")).unwrap();
    assert!(summary.contains("events-00006.parquet"), "{summary}");
}
