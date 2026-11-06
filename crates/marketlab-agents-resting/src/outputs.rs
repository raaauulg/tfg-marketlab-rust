//! The extra run-directory outputs of the resting population and the event taker.
//!
//! The file names and manifest keys below are kept for format compatibility with the analysis
//! tools of the Python research prototype; they are a stable output format and do not follow the
//! naming of the rest of the crate. What each file contains:
//!
//! * `m5_agents.json`: the agent diagnostics record (counters and series per agent group). Keys
//!   `resting_population` ([`resting_population_diagnostics`]) and `event_taker`
//!   ([`event_taker_diagnostics`]) plus whatever the host gathers from other agents; the file is
//!   `json.dumps(record, sort_keys=True, allow_nan=False) + "\n"` ([`write_agent_diagnostics`],
//!   [`dumps_sorted`]).
//! * `i5_touch_cancels.parquet` (always with a resting-population group): cancellations and
//!   reductions of the population's own orders at the best price; `ts_ns` int64, `side` string,
//!   `price_ticks` int64, `lots` int64 ([`write_touch_cancels`]).
//! * `i5_p1.parquet` (`ts_ns`, `p1`, `public_ns`, `recv_ns`, int64: the sampled reference price
//!   and its public and receive times) and `i5_events.parquet` (17 columns: one row per candidate
//!   reference-price move and what the agent did), only with `event_response` on
//!   ([`write_event_response`]).
//! * `event_taker_events.parquet` (9 columns) with an event_taker group
//!   ([`write_event_taker_events`]).
//!
//! Every field is nullable, ZSTD, written through a hidden temp file and renamed.

use crate::common::*;
use crate::event_taker::*;
use crate::resting::*;
use anyhow::{Context, Result};
use arrow_array::{ArrayRef, BooleanArray, Float64Array, Int64Array, RecordBatch, StringArray};
use arrow_schema::{DataType, Field, Schema};
use marketlab_config::decimal::shortest_float_repr;
use parquet::arrow::ArrowWriter;
use parquet::basic::{Compression, ZstdLevel};
use parquet::file::properties::WriterProperties;
use serde_json::{json, Map, Value};
use std::path::Path;
use std::sync::Arc;

// ---------------------------------------------------------------------------- strict JSON

fn esc(s: &str, out: &mut String) {
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\u{08}' => out.push_str("\\b"),
            '\u{0c}' => out.push_str("\\f"),
            c if (c as u32) < 0x20 || (c as u32) > 0x7e => {
                let mut buf = [0u16; 2];
                for u in c.encode_utf16(&mut buf) {
                    out.push_str(&format!("\\u{:04x}", u));
                }
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

fn dump_into(v: &Value, out: &mut String) {
    match v {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                out.push_str(&i.to_string());
            } else if let Some(u) = n.as_u64() {
                out.push_str(&u.to_string());
            } else {
                let f = n.as_f64().unwrap();
                assert!(f.is_finite(), "allow_nan=False");
                out.push_str(&shortest_float_repr(f));
            }
        }
        Value::String(s) => esc(s, out),
        Value::Array(a) => {
            out.push('[');
            for (i, x) in a.iter().enumerate() {
                if i > 0 {
                    out.push_str(", ");
                }
                dump_into(x, out);
            }
            out.push(']');
        }
        Value::Object(m) => {
            let mut keys: Vec<&String> = m.keys().collect();
            keys.sort();
            out.push('{');
            for (i, k) in keys.into_iter().enumerate() {
                if i > 0 {
                    out.push_str(", ");
                }
                esc(k, out);
                out.push_str(": ");
                dump_into(&m[k], out);
            }
            out.push('}');
        }
    }
}

/// Compact JSON with sorted keys, no NaN and ASCII-escaped strings (the same text as Python's
/// `json.dumps(v, sort_keys=True, allow_nan=False)`), the format of the agent diagnostics file (`m5_agents.json`).
pub fn dumps_sorted(v: &Value) -> String {
    let mut s = String::new();
    dump_into(v, &mut s);
    s
}

fn write_atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    let name = path.file_name().unwrap().to_string_lossy().to_string();
    let tmp = path.with_file_name(format!(".{name}.tmp"));
    std::fs::write(&tmp, bytes).with_context(|| format!("writing {}", tmp.display()))?;
    std::fs::rename(&tmp, path).with_context(|| format!("renaming to {}", path.display()))?;
    Ok(())
}

/// Writes the agent diagnostics file (`m5_agents.json`): `record` holds the top-level keys the runner gathered (`quoting_layer`,
/// `resting_population`, `event_taker`, `metaorders`, `position_target`, ...).
///
/// # Errors
/// Returns an error if the file cannot be written.
pub fn write_agent_diagnostics(run_dir: &Path, record: &Map<String, Value>) -> Result<()> {
    let text = dumps_sorted(&Value::Object(record.clone())) + "\n";
    write_atomic(&run_dir.join("m5_agents.json"), text.as_bytes())
}

// ------------------------------------------------------------------------- diagnostics

fn side_map<T>(f: impl Fn(usize) -> T) -> Value
where
    Value: From<T>,
{
    let mut m = Map::new();
    for (s, name) in SIDES.iter().enumerate() {
        m.insert(name.to_string(), Value::from(f(s)));
    }
    Value::Object(m)
}

fn named(names: &[&str], vals: &[i64]) -> Value {
    let mut m = Map::new();
    for (n, v) in names.iter().zip(vals) {
        m.insert(n.to_string(), json!(v));
    }
    Value::Object(m)
}

/// `RestingPopulationStrategy.resting_population_diagnostics` (the `resting_population` key of
/// `m5_agents.json`).
///
/// # Panics
/// Panics only if an internal invariant is broken (an `unwrap` or `expect` on a value guaranteed by earlier validation, or a poisoned lock); this indicates a bug, not invalid input.
pub fn resting_population_diagnostics(h: &RestingHandle) -> Value {
    let d = h.diag.borrow();
    let p = &h.params;
    let mut steps = Map::new();
    for (&(side, sign, age), &n) in &d.steps {
        let s = steps
            .entry(SIDES[side])
            .or_insert_with(|| json!({}))
            .as_object_mut()
            .unwrap();
        let g = s
            .entry(SIGNS[sign])
            .or_insert_with(|| json!({}))
            .as_object_mut()
            .unwrap();
        g.insert(AGES[age].to_string(), json!(n));
    }
    let mut rej = Map::new();
    for (k, v) in &d.rejections {
        rej.insert(k.to_string(), json!(v));
    }
    let mut r = Map::new();
    r.insert("phase_ns".into(), json!(d.phase_ns));
    r.insert("steps".into(), Value::Object(steps));
    r.insert(
        "adds".into(),
        side_map(|s| json!({"orders": d.adds[s][0], "lots": d.adds[s][1]})),
    );
    r.insert("adds_by_routine".into(), named(&ROUTINES[..4], &d.adds_by_routine));
    r.insert(
        "cancels".into(),
        side_map(|s| json!({"orders": d.cancels[s][0], "reductions": d.cancels[s][1], "lots": d.cancels[s][2]})),
    );
    r.insert("renewals".into(), named(&SIDES, &d.renewals));
    r.insert("gap_closes".into(), named(&SIDES, &d.gap_closes));
    r.insert("steps_blocked".into(), named(&SIDES, &d.steps_blocked));
    r.insert("rejections".into(), Value::Object(rej));
    r.insert(
        "rejections_by_routine".into(),
        named(&ROUTINES, &d.rejections_by_routine),
    );
    r.insert("adopted_replacements".into(), json!(d.adopted_replacements));
    r.insert("invalid_run".into(), json!(d.invalid_run));
    r.insert("reference_trades".into(), json!(d.reference_trades));
    r.insert("touch_cancel_records".into(), json!(d.tc_ts.len()));
    r.insert("max_open_orders".into(), json!(d.max_open));
    r.insert("l1_out_of_order".into(), json!(d.l1_out_of_order));
    if p.event_response {
        r.insert(
            "event_response".into(),
            json!({
                "events": side_map(|s| named(&MOVES, &d.ev_events[s])),
                "applied": d.ev_applied,
                "applied_no_own_lots": d.ev_applied_no_own,
                "skipped": named(&EV_SKIP_REASONS, &d.ev_skipped),
                "lots_cancelled": d.ev_cancelled,
                "lots_added": d.ev_added,
                "episode_end": named(&EV_EPISODE_ENDS, &d.ev_ends),
                "steps_without_draw": d.ev_no_draw,
            }),
        );
    }
    if p.trade_conditioning {
        r.insert("steps_by_tr".into(), named(&TRS, &d.steps_by_tr));
    }
    if let Some(mode) = p.queue_granularity_name() {
        r.insert(
            "queue_granularity".into(),
            json!({
                "mode": mode,
                "cancels": d.qg_cancels,
                "reductions": d.qg_reductions,
                "withdrawals": d.qg_withdrawals,
                "withdrawals_with_reduction": d.qg_withdrawals_with_reduction,
            }),
        );
    }
    if let Some(bound) = p.v_anchor_bound_ppm {
        let mut by_routine = Map::new();
        for (i, name) in ROUTINES[..4].iter().enumerate() {
            by_routine.insert(
                name.to_string(),
                json!({"orders": d.va_supp_routine[i][0], "lots": d.va_supp_routine[i][1]}),
            );
        }
        r.insert(
            "v_anchor".into(),
            json!({
                "bound_ppm": bound,
                "base_ticks": p.v_anchor_base_ticks,
                "suppressed_by_routine": Value::Object(by_routine),
                "suppressed_by_side": side_map(|s| json!({"orders": d.va_supp_side[s][0], "lots": d.va_supp_side[s][1]})),
                "cancels": side_map(|s| json!({"orders": d.va_cancels[s][0], "lots": d.va_cancels[s][1]})),
                "steps_with_v_pub": d.va_steps_with,
                "steps_without_v_pub": d.va_steps_without,
                "steps_outside_bound": d.va_steps_outside,
            }),
        );
    }
    if let Some(g) = &p.gap_conditioning {
        let names = g.variant.bucket_names();
        let n = names.len();
        r.insert(
            "gap_conditioning".into(),
            json!({
                "variant": g.variant.name(),
                "base_ticks": g.base_ticks,
                "edge_ticks": g.edge_ticks,
                "steps": side_map(|s| named(names, &d.gap_steps[s][..n])),
                "draws": side_map(|s| named(names, &d.gap_draws[s][..n])),
                "fallbacks": side_map(|s| named(&names[1..], &d.gap_fallbacks[s][1..n])),
                "steps_without_v_pub": d.gap_without_v_pub,
            }),
        );
    }
    if p.renewal_by_move.is_some() {
        r.insert(
            "renewal_by_move".into(),
            json!({
                "renewals": side_map(|s| named(&RBM_MOVES, &d.rbm_renewals[s])),
                "fallbacks": side_map(|s| named(&MOVES, &d.rbm_fallbacks[s])),
            }),
        );
    }
    Value::Object(r)
}

/// `EventTakerStrategy.event_taker_diagnostics` (the `event_taker` key of `m5_agents.json`).
pub fn event_taker_diagnostics(h: &EtHandle) -> Value {
    let d = h.diag.borrow();
    let events: i64 = d.events.iter().flatten().sum();
    let n_reasons = if d.conditional { 7 } else { 5 };
    let all_names: Vec<&str> = NO_ACTION_REASONS
        .iter()
        .chain(CONDITIONAL_NO_ACTION_REASONS.iter())
        .copied()
        .collect();
    let mut rej = Map::new();
    for (k, v) in &d.rejections {
        rej.insert(k.clone(), json!(v));
    }
    let mut r = Map::new();
    r.insert("candidates".into(), json!(d.candidates));
    r.insert("events".into(), side_map(|s| named(&MOVES, &d.events[s])));
    r.insert(
        "no_action".into(),
        named(&all_names[..n_reasons], &d.no_action[..n_reasons]),
    );
    r.insert("plans".into(), json!(d.plans));
    r.insert("orders_sent".into(), json!(d.orders_sent));
    r.insert("lots_requested".into(), json!(d.lots_requested));
    r.insert("lots_executed".into(), json!(d.lots_executed));
    r.insert("children_not_sent_level_closed".into(), json!(d.not_sent_closed));
    r.insert("rejections".into(), Value::Object(rej));
    let frac = if events != 0 {
        d.no_action[2] as f64 / events as f64
    } else {
        0.0
    };
    r.insert("renewed_touch_fraction".into(), json!(frac));
    r.insert("final_inventory_lots".into(), json!(d.inventory));
    r.insert("max_abs_inventory_lots".into(), json!(d.max_abs_inventory));
    r.insert("inventory_end_of_10min_blocks".into(), json!(d.blocks));
    if d.conditional {
        r.insert(
            "conditional".into(),
            json!({"decisions": d.cond_decisions, "r_obs_ge_0": d.cond_r_ge_0, "depleted": d.cond_depleted}),
        );
        let mut by = Map::new();
        for (k, c) in &d.cond_cells {
            by.insert(
                k.clone(),
                json!({"decisions": c[0], "r_obs_ge_0": c[1], "depleted": c[2]}),
            );
        }
        r.insert("conditional_by_cell".into(), Value::Object(by));
    }
    Value::Object(r)
}

/// The manifest's `i5_inputs` entry (the key name is kept for format compatibility): `{"path", "sha256"}` of the loaded inputs file.
pub fn resting_inputs_manifest(h: &RestingHandle) -> Value {
    json!({"path": h.params.inputs.path, "sha256": h.params.inputs.sha256})
}

/// The `i5_events.parquet` rows as JSON objects (one object per row), for tests and tools.
pub fn resting_event_rows_json(h: &RestingHandle) -> Vec<Value> {
    h.diag
        .borrow()
        .ev_rows
        .iter()
        .map(|r| {
            json!({"ts_ns": r.ts_ns, "p0": r.p0, "p1": r.p1, "is_event": r.is_event, "side": r.side, "move": r.mv,
                   "best_price": r.best_price, "best_qty": r.best_qty, "prev_best_price": r.prev_best_price,
                   "prev_best_qty": r.prev_best_qty, "blocked": r.blocked, "other_renewed": r.other_renewed,
                   "q": r.q, "r": r.r, "lots": r.lots, "status": r.status, "reason": r.reason})
        })
        .collect()
}

/// `event_taker_events.parquet` rows as JSON objects (one object per row).
pub fn event_taker_rows_json(h: &EtHandle) -> Vec<Value> {
    h
        .diag
        .borrow()
        .rows
        .iter()
        .map(|r| json!({"ts_ns": r.ts_ns, "p0": r.p0, "p1": r.p1, "is_event": r.is_event, "side": r.side, "move": r.mv, "bucket": r.bucket, "status": r.status, "reason": r.reason}))
        .collect()
}

// ------------------------------------------------------------------------------- parquet

fn props() -> WriterProperties {
    WriterProperties::builder()
        .set_compression(Compression::ZSTD(ZstdLevel::default()))
        .build()
}

fn write_parquet(path: &Path, fields: Vec<(&str, DataType)>, cols: Vec<ArrayRef>) -> Result<()> {
    let schema = Arc::new(Schema::new(
        fields
            .into_iter()
            .map(|(n, t)| Field::new(n, t, true))
            .collect::<Vec<_>>(),
    ));
    let batch = RecordBatch::try_new(schema.clone(), cols)?;
    let name = path.file_name().unwrap().to_string_lossy().to_string();
    let tmp = path.with_file_name(format!(".{name}.tmp"));
    let res = (|| -> Result<()> {
        let file = std::fs::File::create(&tmp)?;
        let mut w = ArrowWriter::try_new(file, schema, Some(props()))?;
        if batch.num_rows() > 0 {
            w.write(&batch)?;
        }
        w.close()?;
        std::fs::rename(&tmp, path)?;
        Ok(())
    })();
    if res.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    res.with_context(|| format!("writing {}", path.display()))
}

fn i64s(v: impl IntoIterator<Item = i64>) -> ArrayRef {
    Arc::new(Int64Array::from_iter_values(v))
}
fn oi64s(v: impl IntoIterator<Item = Option<i64>>) -> ArrayRef {
    Arc::new(Int64Array::from_iter(v))
}
fn strs<'a>(v: impl IntoIterator<Item = Option<&'a str>>) -> ArrayRef {
    Arc::new(StringArray::from_iter(v))
}
fn bools(v: impl IntoIterator<Item = bool>) -> ArrayRef {
    Arc::new(BooleanArray::from_iter(v.into_iter().map(Some)))
}

/// Writes `i5_touch_cancels.parquet`: the cancellations and reductions of own orders at the best price.
///
/// # Errors
/// Returns an error if the file cannot be written.
pub fn write_touch_cancels(run_dir: &Path, h: &RestingHandle) -> Result<()> {
    let d = h.diag.borrow();
    write_parquet(
        &run_dir.join("i5_touch_cancels.parquet"),
        vec![
            ("ts_ns", DataType::Int64),
            ("side", DataType::Utf8),
            ("price_ticks", DataType::Int64),
            ("lots", DataType::Int64),
        ],
        vec![
            i64s(d.tc_ts.iter().copied()),
            strs(d.tc_side.iter().map(|s| Some(SIDES[*s as usize]))),
            i64s(d.tc_price.iter().copied()),
            i64s(d.tc_lots.iter().copied()),
        ],
    )
}

/// Writes `i5_p1.parquet` (reference price samples) and `i5_events.parquet` (candidate
/// reference-price moves); the host calls it only with
/// `event_response` on (`h.params.event_response`).
///
/// # Errors
/// Returns an error if a file cannot be written.
pub fn write_event_response(run_dir: &Path, h: &RestingHandle) -> Result<()> {
    let d = h.diag.borrow();
    write_parquet(
        &run_dir.join("i5_p1.parquet"),
        vec![
            ("ts_ns", DataType::Int64),
            ("p1", DataType::Int64),
            ("public_ns", DataType::Int64),
            ("recv_ns", DataType::Int64),
        ],
        vec![
            i64s(d.p1_ts.iter().copied()),
            i64s(d.p1_price.iter().copied()),
            i64s(d.p1_public.iter().copied()),
            i64s(d.p1_recv.iter().copied()),
        ],
    )?;
    let rows = &d.ev_rows;
    write_parquet(
        &run_dir.join("i5_events.parquet"),
        vec![
            ("ts_ns", DataType::Int64),
            ("p0", DataType::Int64),
            ("p1", DataType::Int64),
            ("is_event", DataType::Boolean),
            ("side", DataType::Utf8),
            ("move", DataType::Utf8),
            ("best_price", DataType::Int64),
            ("best_qty", DataType::Int64),
            ("prev_best_price", DataType::Int64),
            ("prev_best_qty", DataType::Int64),
            ("blocked", DataType::Boolean),
            ("other_renewed", DataType::Boolean),
            ("q", DataType::Int64),
            ("r", DataType::Float64),
            ("lots", DataType::Int64),
            ("status", DataType::Utf8),
            ("reason", DataType::Utf8),
        ],
        vec![
            i64s(rows.iter().map(|r| r.ts_ns)),
            i64s(rows.iter().map(|r| r.p0)),
            i64s(rows.iter().map(|r| r.p1)),
            bools(rows.iter().map(|r| r.is_event)),
            strs(rows.iter().map(|r| Some(r.side))),
            strs(rows.iter().map(|r| Some(r.mv))),
            oi64s(rows.iter().map(|r| r.best_price)),
            oi64s(rows.iter().map(|r| r.best_qty)),
            oi64s(rows.iter().map(|r| r.prev_best_price)),
            oi64s(rows.iter().map(|r| r.prev_best_qty)),
            bools(rows.iter().map(|r| r.blocked)),
            bools(rows.iter().map(|r| r.other_renewed)),
            oi64s(rows.iter().map(|r| r.q)),
            Arc::new(Float64Array::from_iter(rows.iter().map(|r| r.r))),
            oi64s(rows.iter().map(|r| r.lots)),
            strs(rows.iter().map(|r| Some(r.status))),
            strs(rows.iter().map(|r| r.reason)),
        ],
    )
}

/// Writes `event_taker_events.parquet`: one row per event-taker decision (9 columns).
///
/// # Errors
/// Returns an error if the file cannot be written.
pub fn write_event_taker_events(run_dir: &Path, h: &EtHandle) -> Result<()> {
    let d = h.diag.borrow();
    let rows = &d.rows;
    write_parquet(
        &run_dir.join("event_taker_events.parquet"),
        vec![
            ("ts_ns", DataType::Int64),
            ("p0", DataType::Int64),
            ("p1", DataType::Int64),
            ("is_event", DataType::Boolean),
            ("side", DataType::Utf8),
            ("move", DataType::Utf8),
            ("bucket", DataType::Utf8),
            ("status", DataType::Utf8),
            ("reason", DataType::Utf8),
        ],
        vec![
            i64s(rows.iter().map(|r| r.ts_ns)),
            i64s(rows.iter().map(|r| r.p0)),
            i64s(rows.iter().map(|r| r.p1)),
            bools(rows.iter().map(|r| r.is_event)),
            strs(rows.iter().map(|r| Some(r.side))),
            strs(rows.iter().map(|r| Some(r.mv))),
            strs(rows.iter().map(|r| r.bucket)),
            strs(rows.iter().map(|r| Some(r.status))),
            strs(rows.iter().map(|r| r.reason)),
        ],
    )
}
