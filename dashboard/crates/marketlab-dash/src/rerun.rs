//! A recording replayed from what it says reproduces it: the specification and the action log of its
//! `hello` (and, with a twin, the specification of B and the length of its log), rebuilt from `t = 0`
//! and compared with the hashes the recording carries (`marketlab-dash verify --recording`).
//!
//! A finished session carries its `verify` event: the event-log hash, the economic hash and the event
//! count at the horizon (`twin` for B). A session saved before its horizon carries the hash of every
//! slow block: the replay goes to the last one and compares the event-log hash and the event count of
//! each feed there.
//!
//! The stream is also compared with the log it claims: every `action` event with `ok: true` announced
//! a record of the log, so those events, in order, must be the log as it grew after the stream began
//! (its tail; a session started from a log replays its first records before its stream begins).

use crate::engine::{Engine, EngineConfig, Observe, SessionDesc, Twin, SECOND_NS};
use crate::recording::Reader;
use crate::settings::{Presets, SessionRequest};
use crate::wire::{self, Envelope};
use anyhow::{bail, Context, Result};
use marketlab_live::BuildDeps;
use serde_json::{json, Map, Value};
use std::path::Path;
use std::time::Instant;

/// The description a `spec` of a `hello` names (`hello.session.spec`, or `feeds[1].spec`).
///
/// # Errors
/// Fails if the preset is unknown or unavailable here, or the specification is malformed.
pub fn desc_of(presets: &Presets, spec: &Value, horizon_ns: i64, id: &str) -> Result<SessionDesc> {
    let preset = spec["preset"].as_str().context("the specification has no preset")?;
    let mut overrides: Map<String, Value> = spec["overrides"].as_object().cloned().unwrap_or_default();
    if let Some(seed) = spec["seed"].as_u64() {
        overrides.insert("seed".into(), Value::from(seed));
    }
    let seats = spec["seats"].as_array().map_or(0, Vec::len);
    let req = SessionRequest {
        preset: Some(preset.to_string()),
        duration_s: Some(horizon_ns as f64 / SECOND_NS as f64),
        warmup_s: Some(0.0),
        seats: Some(seats),
        overrides: Some(overrides),
        probes: Some(spec["probes"].as_bool().unwrap_or(true)),
        ..SessionRequest::default()
    };
    let desc = presets.resolve(&req, id)?;
    // `model` (protocol draft 7) is absent from earlier recordings: they are of the reference model, the model
    // of their presets
    let model = spec["model"].as_str().unwrap_or(marketlab_live::DEFAULT_MODEL);
    if desc.spec.model != model {
        bail!(
            "the recording is of model {model}, and preset {preset} here runs model {}",
            desc.spec.model
        );
    }
    if desc.spec.duration_ns != horizon_ns {
        bail!(
            "the horizon {horizon_ns} ns is not a whole number of nanoseconds of the request ({})",
            desc.spec.duration_ns
        );
    }
    // the seats as recorded (their latency comes from `desk.latency`)
    if let Some(rec) = spec["seats"].as_array() {
        for (s, r) in desc.spec.seats.iter().zip(rec) {
            if r["inbound_ns"].as_i64() != Some(s.inbound_ns) || r["outbound_ns"].as_i64() != Some(s.outbound_ns) {
                bail!("the seats of the recording do not have the latency of its `desk.latency`");
            }
        }
    }
    Ok(desc)
}

/// What a recording says it reproduces, and what it carries to compare with.
struct Expected {
    /// The `verify` event, if the session finished.
    verify: Option<Map<String, Value>>,
    /// Per feed: boundary of the last slow block, its event-log hash and its event count.
    last_slow: [Option<(i64, String, u64)>; 2],
    /// The records of the accepted `action` events, in the order of the stream.
    accepted: Vec<Value>,
    /// Boundary of the first frame of the stream.
    start_ns: Option<i64>,
}

fn expected_of(r: &Reader) -> Result<Expected> {
    let quantum = r.hello()["session"]["quantum_ns"].as_i64().unwrap_or(100_000_000);
    let mut out = Expected {
        verify: None,
        last_slow: [None, None],
        accepted: Vec::new(),
        start_ns: None,
    };
    for m in r.messages_from(0)? {
        match wire::peek(&m)? {
            Envelope::Frame { feed, .. } => {
                let f = wire::decode_frame(&m)?;
                // the frames of another instrument of the feed (draft 7) carry no hash of the world
                if f.inst.unwrap_or(0) != 0 {
                    continue;
                }
                out.start_ns.get_or_insert(f.q0 as i64 * quantum);
                if let Some(h) = f.slow.as_ref().and_then(|s| s.hash.as_ref()) {
                    let end = (f.q0 + u64::from(f.n)) as i64 * quantum;
                    if let Some(slot) = out.last_slow.get_mut(usize::from(feed)) {
                        *slot = Some((end, h.log.clone(), h.events));
                    }
                }
            }
            Envelope::Event => {
                let v = wire::decode_value(&m)?;
                if v["kind"] == "verify" {
                    out.verify = v.as_object().cloned();
                }
                if v["kind"] == "action" && v["ok"] == true {
                    out.accepted.push(v["action"].clone());
                }
            }
            _ => {}
        }
    }
    Ok(out)
}

/// Replays a recording and compares. Returns `{ok, until_ns, feeds: [{feed, field, recorded, obtained,
/// ok}], wall_s}`.
///
/// # Errors
/// Fails if the recording cannot be read, names a preset this machine does not have, or its log is
/// refused.
pub fn verify_recording(path: &Path, presets: &Presets, deps: &BuildDeps) -> Result<Value> {
    verify_recording_observed(path, presets, deps, &Observe::default())
}

/// [`verify_recording`] that reports the progress of the replay and can be cancelled ([`Observe`]).
///
/// Besides the comparison, the answer says whether the recording is a run of the reference model (v1.0) that
/// ends in its pinned hashes: `reference: {name, match}` for a session of the reference model (`c99h1`, never
/// an experimental one) whose specification is one of its reference runs, without actions, replayed to its
/// horizon. `match` is true when the hashes obtained are the pinned ones.
///
/// # Errors
/// As [`verify_recording`], and when the replay is cancelled.
pub fn verify_recording_observed(
    path: &Path,
    presets: &Presets,
    deps: &BuildDeps,
    observe: &Observe<'_>,
) -> Result<Value> {
    let began = Instant::now();
    let r = Reader::open(path)?;
    let session = &r.hello()["session"];
    let horizon = session["horizon_ns"].as_i64().context("the recording has no horizon")?;
    let spec = &session["spec"];
    let actions: Vec<Value> = spec["actions"].as_array().cloned().unwrap_or_default();
    let desc = desc_of(presets, spec, horizon, "verify")?;
    let twin = match session["feeds"].get(1).map(|f| &f["spec"]) {
        Some(ts) if ts.is_object() => Some(Twin {
            desc: desc_of(presets, ts, horizon, "verify-twin")?,
            prefix: ts["actions_prefix"]
                .as_u64()
                .context("the twin has no `actions_prefix`")? as usize,
        }),
        _ => None,
    };
    let exp = expected_of(&r)?;
    let cfg = EngineConfig::default();
    let until = match (&exp.verify, &exp.last_slow[0]) {
        (Some(v), _) if v["finished"] == true => horizon,
        (_, Some((t, _, _))) => *t,
        _ => bail!("the recording carries no hash to compare with"),
    };
    let action_row = action_row(&exp, &actions);
    let pure = actions.is_empty();
    let engine = Engine::replay_observed(&desc, actions, twin, until, deps, cfg, observe)?;
    let mut rows = vec![action_row];
    let mut reference = Value::Null;
    let mut row = |feed: usize, field: &str, recorded: Value, obtained: Value| {
        let ok = recorded == obtained;
        rows.push(json!({"feed": feed, "field": field, "recorded": recorded, "obtained": obtained, "ok": ok}));
    };
    if let Some(v) = exp.verify.as_ref().filter(|_| until == horizon) {
        let got = engine.verify_fields()?;
        for k in ["log_hash", "econ_hash", "events"] {
            row(0, k, v[k].clone(), got[k].clone());
        }
        // the reference runs of the validated model only: an experimental model never stands for v1.0
        let validated = desc.model.id() == marketlab_live::DEFAULT_MODEL && !desc.model.experimental();
        if let (Some(r), true) = (&desc.reference, validated && pure) {
            let e = &r.expected;
            let matched = got["log_hash"] == e.log_hash
                && got["econ_hash"] == e.economic_hash
                && got["events"].as_u64() == Some(e.event_count);
            reference = json!({"name": r.name, "match": matched});
        }
        if let Some(t) = v.get("twin") {
            let g = got.get("twin").cloned().unwrap_or(Value::Null);
            for k in ["log_hash", "econ_hash", "events"] {
                row(1, k, t[k].clone(), g[k].clone());
            }
        }
    } else {
        let digests = engine.digests()?;
        for (feed, d) in digests.iter().enumerate() {
            match &exp.last_slow[feed] {
                Some((t, log, events)) if *t == until => {
                    row(
                        feed,
                        "log_hash",
                        Value::from(log.clone()),
                        Value::from(d.log_hash.clone()),
                    );
                    row(feed, "events", Value::from(*events), Value::from(d.events));
                }
                _ => {}
            }
        }
    }
    let ok = rows.len() > 1 && rows.iter().all(|r| r["ok"] == true);
    Ok(json!({
        "recording": path.display().to_string(), "ok": ok, "until_ns": until, "horizon_ns": horizon,
        "feeds": 1 + usize::from(engine.twin().is_some()), "actions": engine.actions().len(),
        "rows": rows, "reference": reference, "wall_s": began.elapsed().as_secs_f64(),
    }))
}

/// The row that compares the accepted `action` events of the stream with the log: `recorded` the number
/// of events, `obtained` how many of them are the record of the log at their place (the log's tail), `ok`
/// when all are and the records before them were applied before the stream began.
fn action_row(exp: &Expected, log: &[Value]) -> Value {
    let n = exp.accepted.len();
    let k = log.len().saturating_sub(n);
    let tail = &log[k..];
    let matched = exp.accepted.iter().zip(tail).filter(|(a, b)| a == b).count();
    let start = exp.start_ns.unwrap_or(0);
    let unannounced = log[..k]
        .iter()
        .filter(|r| r["boundary_ns"].as_i64().is_none_or(|b| b > start))
        .count();
    let ok = n <= log.len() && matched == n && unannounced == 0;
    let mut row = json!({"feed": 0, "field": "actions", "recorded": n, "obtained": matched, "ok": ok});
    if !ok {
        let first = exp.accepted.iter().zip(tail).position(|(a, b)| a != b);
        row["detail"] = Value::from(match (n > log.len(), first) {
            (true, _) => format!(
                "the stream accepted {n} action(s) and the log holds {}: an accepted action is missing from the log",
                log.len()
            ),
            (false, Some(i)) => format!(
                "accepted action {i} of the stream is not record {} of the log: {} against {}",
                k + i,
                exp.accepted[i],
                tail[i]
            ),
            (false, None) => format!(
                "{unannounced} record(s) of the log were applied after the stream began without an `action` event"
            ),
        });
    }
    row
}
