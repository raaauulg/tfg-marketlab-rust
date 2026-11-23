//! The cumulative fees per agent of `slow.acct` (`feeq_f64`, `feeb_f64`) against the balances and the trades of the
//! world and the exchange's fee ledger, exactly, in the integer units of the exchange.

mod common;

use common::synthetic;
use marketlab_core::types::Side;
use marketlab_dash::engine::{Engine, EngineConfig};
use marketlab_dash::wire::col;
use std::collections::HashMap;

#[test]
fn the_fees_of_the_accounts_close_with_the_balances_the_trades_and_the_exchange() {
    let desc = synthetic(12.0, 2, 1);
    let mut e = Engine::build(&desc, &common::deps(), EngineConfig::default()).unwrap();
    e.retain_batches(true);
    let meta = e.world().meta();
    let n_total = meta.n_agents + meta.seat_ids.len();
    let params = e.world().exchange().params().clone();
    let (qupn, bupl) = (params.quote_units_per_notional as f64, params.base_units_per_lot as f64);
    let hello = e.hello().clone();
    let feed = &hello["session"]["feeds"][0];
    let tick = feed["tick_size"].as_f64().unwrap();
    let lot = feed["lot_size"].as_f64().unwrap();
    // balances in raw units of the exchange: (quote, base)
    let balances = |e: &Engine| -> Vec<(i64, i64)> {
        (0..n_total)
            .map(|id| {
                let b = e.world().balances(id as i64);
                (b.quote_free + b.quote_locked, b.base_free + b.base_locked)
            })
            .collect()
    };
    // asset units of the wire back to the integer units of the exchange
    let quote_units = |v: f64| (v * qupn / (tick * lot)).round() as i64;
    let base_units = |v: f64| (v * bupl / lot).round() as i64;
    let qup = params.quote_units_per_notional;
    let bup = params.base_units_per_lot;
    let mut before = balances(&e);
    // what the fees of each agent must be, from its balances and its trades: (quote units, base units)
    let mut expected = vec![(0i64, 0i64); n_total];
    let mut last: Option<(Vec<f64>, Vec<f64>)> = None;
    let mut q = 0u64;
    while !e.finished() {
        if q == 20 || q == 60 {
            // marketable limit orders, 20 ticks through the touch
            let book = e.world().book();
            let (side, limit) = if q == 20 {
                (1, book.ask_levels()[0].price + 20)
            } else {
                (-1, book.bid_levels()[0].price - 20)
            };
            e.inject(
                &serde_json::json!({"kind": "large_order", "seat": 0, "side": side, "qty": 4000, "limit_price": limit}),
            )
            .unwrap();
        }
        let frames = e.step().unwrap();
        q += 1;
        let after = balances(&e);
        // per agent, in raw units: cash and base the trades moved
        let mut flow: HashMap<usize, (i64, i64)> = HashMap::new();
        for t in &e.last_batch().unwrap().trades {
            let (buyer, seller) = if t.aggressor == Side::Buy {
                (t.taker_agent, t.maker_agent)
            } else {
                (t.maker_agent, t.taker_agent)
            };
            let cash = t.price * t.qty * qup;
            if let Ok(b) = usize::try_from(buyer) {
                let f = flow.entry(b).or_default();
                f.0 -= cash;
                f.1 += t.qty * bup;
            }
            if let Ok(s) = usize::try_from(seller) {
                let f = flow.entry(s).or_default();
                f.0 += cash;
                f.1 -= t.qty * bup;
            }
        }
        for i in 0..n_total {
            let (cash, base) = flow.get(&i).copied().unwrap_or_default();
            let quote_fee = cash - (after[i].0 - before[i].0);
            let base_fee = base - (after[i].1 - before[i].1);
            assert!(
                quote_fee >= 0 && base_fee >= 0,
                "no rebate in this preset (agent {i}: {quote_fee} quote units, {base_fee} base units)"
            );
            expected[i].0 += quote_fee;
            expected[i].1 += base_fee;
        }
        before = after;
        for f in &frames {
            if let Some(acct) = f.slow.as_ref().and_then(|s| s.acct.as_ref()) {
                let (feeq, feeb) = (col::<f64>(&acct.feeq_f64).unwrap(), col::<f64>(&acct.feeb_f64).unwrap());
                assert_eq!((feeq.len(), feeb.len()), (n_total, n_total));
                for i in 0..n_total {
                    assert_eq!(
                        (quote_units(feeq[i]), base_units(feeb[i])),
                        expected[i],
                        "agent {i} at quantum {q}"
                    );
                }
                last = Some((feeq, feeb));
            }
        }
    }
    let (feeq, feeb) = last.expect("account blocks");
    let seat = meta_seat(&e);
    assert!(
        feeq[seat] > 0.0 && feeb[seat] > 0.0,
        "the desk paid fees in both assets on its two orders"
    );
    // the observer's totals per asset: those of the agents (ids >= 0) are the columns, exactly; with the initial
    // liquidity they are the exchange's fee ledger
    let totals = e.world().tap_totals().unwrap();
    let (mut quote_agents, mut base_agents) = (0i64, 0i64);
    let (mut quote_all, mut base_all) = (0i64, 0i64);
    for ((agent, asset), &units) in &totals.fees_by_agent {
        let is_quote = **asset == *params.quote_asset;
        if is_quote {
            quote_all += units;
        } else {
            base_all += units;
        }
        if *agent >= 0 {
            if is_quote {
                quote_agents += units;
            } else {
                base_agents += units;
            }
        }
    }
    for (asset, units) in e.world().exchange().fee_ledger() {
        let total = if **asset == *params.quote_asset {
            quote_all
        } else {
            base_all
        };
        assert_eq!(*units, total, "fee ledger of {asset}");
    }
    assert!(quote_agents > 0 && base_agents > 0, "fees in both assets");
    assert_eq!(feeq.iter().map(|&v| quote_units(v)).sum::<i64>(), quote_agents);
    assert_eq!(feeb.iter().map(|&v| base_units(v)).sum::<i64>(), base_agents);
}

fn meta_seat(e: &Engine) -> usize {
    let meta = e.world().meta();
    usize::try_from(meta.seat_ids[0]).unwrap()
}
