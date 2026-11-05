//! Exact replay of exchange traces recorded from the reference prototype (the
//! `testdata/traces/*.jsonl.gz` files): rebuilds the exchange from `init`, re-injects every call and
//! compares reports, trades, deltas, `post` summaries and `dump`s field by field.

use std::collections::HashMap;
use std::io::BufRead;
use std::sync::Arc;

use serde_json::{json, Map, Value};

use crate::exchange::{FeeSchedule, SimulatedExchange, SymbolParams};
use crate::types::*;

/// Outcome of replaying a trace.
#[derive(Debug, Default)]
pub struct ReplaySummary {
    /// Exchange calls replayed.
    pub calls: u64,
    /// State dumps compared.
    pub dumps: u64,
    /// Number of field-level differences found.
    pub discrepancies: u64,
    /// First discrepancies (at most 20) with context.
    pub details: Vec<String>,
}

impl ReplaySummary {
    fn add(&mut self, ctx: &str, diffs: Vec<String>) {
        for d in diffs {
            self.discrepancies += 1;
            if self.details.len() < 20 {
                self.details.push(format!("{ctx}: {d}"));
            }
        }
    }
}

// ---- JSON views of the Rust values (field order and names as in the recorded traces) ----------

fn opt(v: Option<i64>) -> Value {
    v.map_or(Value::Null, |x| json!(x))
}

/// JSON view of an execution report, with the field names of the recorded traces.
pub fn report_json(r: &ExecutionReport) -> Value {
    json!({
        "order_id": r.order_id, "client_order_id": &*r.client_order_id, "agent_id": r.agent_id,
        "symbol": &*r.symbol, "status": r.status.as_str(), "time_ns": r.time_ns,
        "last_filled_qty": r.last_filled_qty, "last_filled_price": opt(r.last_filled_price),
        "cumulative_filled_qty": r.cumulative_filled_qty, "remaining_qty": r.remaining_qty,
        "fee_paid": r.fee_paid, "fee_asset": r.fee_asset.as_ref().map_or(Value::Null, |a| json!(&**a)),
        "reason": r.reason.map_or(Value::Null, |x| json!(x.as_str())), "trade_id": opt(r.trade_id),
        "replaces_order_id": opt(r.replaces_order_id),
    })
}

/// JSON view of a trade.
pub fn trade_json(t: &Trade) -> Value {
    json!({
        "trade_id": t.trade_id, "symbol": &*t.symbol, "price": t.price, "quantity": t.quantity,
        "time_ns": t.time_ns, "aggressor_side": t.aggressor_side.as_str(),
        "maker_order_id": t.maker_order_id, "taker_order_id": t.taker_order_id,
        "maker_agent_id": t.maker_agent_id, "taker_agent_id": t.taker_agent_id,
    })
}

/// JSON view of an L2 delta.
pub fn delta_json(d: &L2Delta) -> Value {
    json!({
        "symbol": &*d.symbol, "side": d.side.as_str(), "price": d.price, "quantity": d.quantity,
        "first_update_id": d.first_update_id, "final_update_id": d.final_update_id, "time_ns": d.time_ns,
    })
}

/// JSON view of an order.
pub fn order_json(o: &Order) -> Value {
    json!({
        "order_id": o.order_id, "client_order_id": &*o.client_order_id, "agent_id": o.agent_id,
        "symbol": &*o.symbol, "side": o.side.as_str(), "type": o.otype.as_str(),
        "quantity": o.quantity, "created_ns": o.created_ns, "price": opt(o.price),
        "stop_price": opt(o.stop_price),
        "time_in_force": o.time_in_force.map_or(Value::Null, |x| json!(x.as_str())),
        "post_only": o.post_only, "stp_mode": o.stp_mode.as_str(), "accepted_ns": opt(o.accepted_ns),
        "replaces_order_id": opt(o.replaces_order_id),
    })
}

fn result_json(r: &EngineResult) -> Value {
    json!({
        "reports": r.reports.iter().map(report_json).collect::<Vec<_>>(),
        "trades": r.trades.iter().map(trade_json).collect::<Vec<_>>(),
        "deltas": r.deltas.iter().map(delta_json).collect::<Vec<_>>(),
    })
}

fn post_json(x: &SimulatedExchange) -> Value {
    let b = x.book();
    let lvl = |p: Option<i64>, side: Side| p.map_or(Value::Null, |p| json!([p, b.level_quantity(side, p)]));
    json!({
        "best_bid": lvl(b.best_bid(), Side::Buy), "best_ask": lvl(b.best_ask(), Side::Sell),
        "n_orders": b.n_resting(), "n_stops": b.n_stops(),
    })
}

fn pairs_json(v: &[(Arc<str>, i64)]) -> Value {
    let mut m = Map::new();
    for (a, x) in v {
        m.insert(a.to_string(), json!(x));
    }
    Value::Object(m)
}

fn dump_json(x: &SimulatedExchange, after_call: u64) -> Value {
    let b = x.book();
    let side_json = |side: Side| -> Value {
        let levels = if side == Side::Buy {
            b.bid_levels()
        } else {
            b.ask_levels()
        };
        Value::Array(
            levels
                .iter()
                .map(|l| {
                    let orders: Vec<Value> = b
                        .level_orders(side, l.price)
                        .iter()
                        .map(|o| json!([o.order_id, o.agent_id, o.remaining_qty]))
                        .collect();
                    json!([l.price, l.quantity, orders])
                })
                .collect(),
        )
    };
    let mut ids: Vec<i64> = x.accounts().agent_ids().to_vec();
    ids.sort_unstable();
    let mut accounts = Map::new();
    for a in ids {
        let mut m = Map::new();
        for (asset, bal) in x.account_snapshot(a) {
            m.insert(asset.to_string(), json!([bal.free, bal.locked]));
        }
        accounts.insert(a.to_string(), Value::Object(m));
    }
    json!({
        "type": "dump", "after_call": after_call, "bids": side_json(Side::Buy), "asks": side_json(Side::Sell),
        "stops": b.stop_orders().iter().map(|o| order_json(o)).collect::<Vec<_>>(),
        "accounts": Value::Object(accounts),
        "fee_ledger": pairs_json(x.fee_ledger()), "fee_ledger_min": pairs_json(x.fee_ledger_min()),
    })
}

/// Recursive field-by-field diff (`expected` = recorded trace, `got` = replayed value).
fn diff(path: &str, expected: &Value, got: &Value, out: &mut Vec<String>) {
    if out.len() >= 50 {
        return;
    }
    match (expected, got) {
        (Value::Object(a), Value::Object(b)) => {
            for (k, va) in a {
                match b.get(k) {
                    Some(vb) => diff(&format!("{path}.{k}"), va, vb, out),
                    None => out.push(format!("{path}.{k}: missing in Rust (expected {va})")),
                }
            }
            for k in b.keys() {
                if !a.contains_key(k) {
                    out.push(format!("{path}.{k}: unexpected in Rust ({})", b[k]));
                }
            }
        }
        (Value::Array(a), Value::Array(b)) => {
            if a.len() != b.len() {
                out.push(format!("{path}: length expected {} got {}", a.len(), b.len()));
            }
            for (i, (x, y)) in a.iter().zip(b).enumerate() {
                diff(&format!("{path}[{i}]"), x, y, out);
            }
        }
        _ => {
            if expected != got {
                out.push(format!("{path}: expected {expected} got {got}"));
            }
        }
    }
}

// ---- parsing the trace ---------------------------------------------------------------------

fn gi(v: &Value, k: &str) -> i64 {
    v[k].as_i64()
        .unwrap_or_else(|| panic!("trace field {k} is not an int: {v}"))
}

fn go(v: &Value, k: &str) -> Option<i64> {
    v.get(k).and_then(|x| x.as_i64())
}

fn gs<'a>(v: &'a Value, k: &str) -> &'a str {
    v[k].as_str()
        .unwrap_or_else(|| panic!("trace field {k} is not a string: {v}"))
}

/// `(mantissa, scale)` of a plain decimal string such as `"0.01000000"`.
fn parse_decimal(s: &str) -> (i128, u32) {
    match s.split_once('.') {
        Some((i, f)) => (format!("{i}{f}").parse().unwrap(), f.len() as u32),
        None => (s.parse().unwrap(), 0),
    }
}

/// `a * b * 10^prec`, exactly (must be an integer).
fn units(a: &str, b: &str, prec: u32) -> i64 {
    let (ma, sa) = parse_decimal(a);
    let (mb, sb) = parse_decimal(b);
    let num = ma * mb * 10i128.pow(prec);
    let den = 10i128.pow(sa + sb);
    assert_eq!(num % den, 0, "units not integral: {a} * {b} * 10^{prec}");
    (num / den) as i64
}

/// Parses an order from its JSON view.
///
/// # Panics
/// On a malformed order.
pub fn parse_order(o: &Value) -> Order {
    let opt_enum = |k: &str| o[k].as_str();
    Order {
        order_id: gi(o, "order_id"),
        client_order_id: gs(o, "client_order_id").into(),
        agent_id: gi(o, "agent_id"),
        symbol: gs(o, "symbol").into(),
        side: Side::from_name(gs(o, "side")).expect("side"),
        otype: OrderType::from_name(gs(o, "type")).expect("type"),
        quantity: gi(o, "quantity"),
        created_ns: gi(o, "created_ns"),
        price: go(o, "price"),
        stop_price: go(o, "stop_price"),
        time_in_force: opt_enum("time_in_force").map(|s| TimeInForce::from_name(s).expect("tif")),
        post_only: o["post_only"].as_bool().unwrap(),
        stp_mode: StpMode::from_name(gs(o, "stp_mode")).expect("stp"),
        accepted_ns: go(o, "accepted_ns"),
        replaces_order_id: go(o, "replaces_order_id"),
    }
}

/// Builds the exchange described by the `init` record of a trace.
///
/// # Panics
/// On a malformed record.
pub fn build_exchange(init: &Value) -> SimulatedExchange {
    let s = &init["symbol"];
    let base_prec = gi(s, "base_asset_precision") as u32;
    let quote_prec = gi(s, "quote_asset_precision") as u32;
    let params = SymbolParams {
        symbol: gs(s, "symbol").into(),
        base_asset: gs(s, "base_asset").into(),
        quote_asset: gs(s, "quote_asset").into(),
        base_units_per_lot: units(gs(s, "step_size"), "1", base_prec),
        quote_units_per_notional: {
            let (m1, s1) = parse_decimal(gs(s, "tick_size"));
            let (m2, s2) = parse_decimal(gs(s, "step_size"));
            let num = m1 * m2 * 10i128.pow(quote_prec);
            let den = 10i128.pow(s1 + s2);
            assert_eq!(num % den, 0);
            (num / den) as i64
        },
        min_notional_native: gi(init, "min_notional_native"),
    };
    let f = &init["fees"];
    let fees = FeeSchedule::new(gi(f, "maker_rate_e8"), gi(f, "taker_rate_e8")).unwrap();
    let mut agent_fees = HashMap::new();
    for (k, v) in init["agent_fees"].as_object().unwrap() {
        agent_fees.insert(
            k.parse::<i64>().unwrap(),
            FeeSchedule::new(gi(v, "maker_rate_e8"), gi(v, "taker_rate_e8")).unwrap(),
        );
    }
    let stp = StpMode::from_name(gs(init, "stp_default")).unwrap();
    let mut x = SimulatedExchange::new(params, fees, agent_fees, stp);
    x.set_next_order_id(gi(init, "order_id_gen_start"));
    x
}

/// Replays a JSONL trace. With `stop_at_first`, returns after the first call that diverges.
///
/// # Panics
/// If the trace cannot be read or is malformed.
pub fn replay<R: BufRead>(reader: R, stop_at_first: bool) -> ReplaySummary {
    let mut sum = ReplaySummary::default();
    let mut x: Option<SimulatedExchange> = None;
    for line in reader.lines() {
        let line = line.expect("read trace line");
        if line.trim().is_empty() {
            continue;
        }
        let rec: Value = serde_json::from_str(&line).expect("trace line is valid JSON");
        let kind = rec["type"].as_str().unwrap_or("").to_string();
        let before = sum.discrepancies;
        match kind.as_str() {
            "init" => x = Some(build_exchange(&rec)),
            "dump" => {
                let ex = x.as_ref().expect("dump before init");
                sum.dumps += 1;
                let mut d = Vec::new();
                diff("dump", &rec, &dump_json(ex, gi(&rec, "after_call") as u64), &mut d);
                sum.add(&format!("dump after call {}", rec["after_call"]), d);
            }
            "end" => {
                let calls = gi(&rec, "calls") as u64;
                if calls != sum.calls {
                    sum.add("end", vec![format!("calls expected {calls} got {}", sum.calls)]);
                }
            }
            "open_account" | "submit" | "cancel" | "amend" => {
                let ex = x.as_mut().expect("call before init");
                sum.calls += 1;
                let i = gi(&rec, "i");
                let inp = &rec["in"];
                let ctx = format!("call {i} ({kind}) in={inp}");
                let mut d: Vec<String> = Vec::new();
                if rec.get("error").is_some() {
                    sum.add(&ctx, vec![format!("trace records an exception: {}", rec["error"])]);
                    continue;
                }
                let result: Option<EngineResult> = match kind.as_str() {
                    "open_account" => {
                        if let Err(e) = ex.open_account(gi(inp, "agent_id"), gi(inp, "quote"), gi(inp, "base")) {
                            d.push(format!("open_account failed: {e}"));
                        }
                        None
                    }
                    "submit" => {
                        let order = parse_order(&inp["order"]);
                        let minted = ex.next_order_id();
                        if minted != order.order_id {
                            d.push(format!("order id generator: minted {minted}, trace {}", order.order_id));
                            ex.set_next_order_id(order.order_id + 1);
                        }
                        Some(ex.submit(order, gi(inp, "event_ns")))
                    }
                    "cancel" => Some(ex.cancel(
                        gi(inp, "order_id"),
                        gi(inp, "agent_id"),
                        gi(inp, "event_ns"),
                        inp["symbol"].as_str(),
                    )),
                    _ => Some(ex.amend(
                        gi(inp, "order_id"),
                        gi(inp, "agent_id"),
                        gi(inp, "event_ns"),
                        go(inp, "new_quantity"),
                        go(inp, "new_price"),
                        inp["symbol"].as_str(),
                    )),
                };
                if let Some(r) = &result {
                    diff("out", &rec["out"], &result_json(r), &mut d);
                }
                diff("post", &rec["post"], &post_json(ex), &mut d);
                sum.add(&ctx, d);
            }
            other => sum.add("trace", vec![format!("unknown record type {other:?}")]),
        }
        if stop_at_first && sum.discrepancies > before {
            break;
        }
    }
    sum
}

/// Replays a `.jsonl` or `.jsonl.gz` file.
///
/// # Errors
/// If the file cannot be opened.
pub fn replay_file(path: &std::path::Path, stop_at_first: bool) -> std::io::Result<ReplaySummary> {
    let f = std::fs::File::open(path)?;
    let gz = path.extension().is_some_and(|e| e == "gz");
    Ok(if gz {
        replay(std::io::BufReader::new(flate2::read::GzDecoder::new(f)), stop_at_first)
    } else {
        replay(std::io::BufReader::new(f), stop_at_first)
    })
}
