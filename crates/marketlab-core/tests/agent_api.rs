//! Extensible agent interface: per-kind default callbacks, `Ctx` views of the agent's latency
//! profile and subscriptions, and per-subscription L1 filters equivalent to the group ones.

use marketlab_core::exchange::{FeeSchedule, SimulatedExchange, SymbolParams};
use marketlab_core::kernel::*;
use marketlab_core::types::*;
use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;
use std::sync::Arc;

const SYM: &str = "BTCUSDT";
const MS: i64 = 1_000_000;
const OBS: i64 = 1;
const MAKER: i64 = 2;
const TAKER: i64 = 3;

fn exch() -> SimulatedExchange {
    let params = SymbolParams {
        symbol: SYM.into(),
        base_asset: "BTC".into(),
        quote_asset: "USDT".into(),
        base_units_per_lot: 1000,
        quote_units_per_notional: 10,
        min_notional_native: 50_000_000,
    };
    SimulatedExchange::new(
        params,
        FeeSchedule::from_bps(10, 10).unwrap(),
        HashMap::new(),
        StpMode::ExpireMaker,
    )
}

fn cfg(ns: i64) -> HostConfig {
    let s = Sampler::random(
        LatencyProfile {
            inbound: LatencyDist::Constant(ns),
            outbound: LatencyDist::Constant(ns),
        },
        marketlab_core::rng::stream_rng(1, "t", 0, "l"),
    );
    let mut c = HostConfig::new(s);
    c.quote = 1_000_000_000_000_000;
    c.base = 1_000_000_000_000;
    c
}

fn limit(side: Side, price: i64, qty: i64) -> Action {
    Action::Submit(Box::new(SubmitOrder {
        client_order_id: "c".into(),
        symbol: SYM.into(),
        side,
        otype: OrderType::Limit,
        quantity: qty,
        price: Some(price),
        stop_price: None,
        time_in_force: Some(TimeInForce::Gtc),
        post_only: false,
        stp_mode: None,
    }))
}

fn l1_sub() -> Subscribe {
    Subscribe::new(Arc::from(SYM), MarketDataKind::L1, None)
}

/// A maker moving the best bid every ms (price changes) and re-sizing it in between
/// (quantity-only changes), plus a crossing sell producing trades.
fn drive(k: &mut Kernel) {
    for i in 0..40 {
        k.schedule_external(MS + i * MS, MAKER, vec![limit(Side::Buy, 8_000_000 + 10 * i, 100)])
            .unwrap();
        k.schedule_external(
            MS + i * MS + MS / 2,
            MAKER,
            vec![limit(Side::Buy, 8_000_000 + 10 * i, 7)],
        )
        .unwrap();
    }
    k.schedule_external(50 * MS, TAKER, vec![limit(Side::Sell, 7_000_000, 300)])
        .unwrap();
    k.run(200 * MS);
}

fn world(obs: Agent, obs_cfg: HostConfig) -> Kernel {
    let mut k = Kernel::new(exch(), EventLog::new(LogSink::Memory));
    k.host(OBS, obs, obs_cfg).unwrap();
    k.host(MAKER, Agent::Scripted(ScriptedAgent::default()), cfg(1000))
        .unwrap();
    k.host(TAKER, Agent::Scripted(ScriptedAgent::default()), cfg(1000))
        .unwrap();
    k
}

fn records(k: &Kernel) -> Vec<(i64, i64, LogKind, i64, i64, String)> {
    k.log()
        .records()
        .iter()
        .map(|r| {
            (
                r.time_ns,
                r.seq,
                r.kind,
                r.sender_id,
                r.recipient_id,
                r.payload_json.clone(),
            )
        })
        .collect()
}

/// Log rows `(time_ns, seq, kind, sender, recipient, payload_json)`.
type LogRows = Vec<(i64, i64, LogKind, i64, i64, String)>;

fn run_scripted(sub: Subscribe, group: impl FnOnce(&mut HostConfig)) -> (LogRows, Vec<Seen>) {
    let mut c = cfg(1000);
    group(&mut c);
    let mut k = world(
        Agent::Scripted(ScriptedAgent::new(vec![vec![Action::Subscribe(sub)]]).recording()),
        c,
    );
    drive(&mut k);
    let Some(Agent::Scripted(a)) = k.agent(OBS) else {
        panic!()
    };
    (records(&k), a.seen.clone())
}

#[test]
fn per_subscription_conflation_equals_group_conflation() {
    let group = run_scripted(l1_sub(), |c| c.l1_min_interval_ns = 5 * MS);
    let own = run_scripted(l1_sub().with_min_interval_ms(5), |_| {});
    assert_eq!(group, own);
    let none = run_scripted(l1_sub(), |_| {});
    assert_ne!(group.1, none.1, "the scenario must exercise conflation");
    assert!(group.0.iter().any(|r| r.2 == LogKind::KernelL1Flush));
}

#[test]
fn per_subscription_price_only_equals_group_flag() {
    let group = run_scripted(l1_sub(), |c| c.l1_price_changes_only = true);
    let own = run_scripted(l1_sub().price_changes_only(), |_| {});
    assert_eq!(group, own);
    let none = run_scripted(l1_sub(), |_| {});
    assert!(
        own.1.len() < none.1.len(),
        "quantity-only quotes are not even scheduled"
    );
    assert!(own.0.len() < none.0.len(), "filtered quotes produce no log rows");
}

#[test]
fn larger_interval_wins_and_default_filter_is_a_noop() {
    let group = run_scripted(l1_sub(), |c| c.l1_min_interval_ns = 5 * MS);
    assert_eq!(
        group,
        run_scripted(l1_sub().with_min_interval_ms(2), |c| c.l1_min_interval_ns = 5 * MS)
    );
    assert_eq!(
        run_scripted(l1_sub().with_min_interval_ms(5), |c| c.l1_min_interval_ns = 2 * MS),
        group
    );
    assert_eq!(
        run_scripted(l1_sub().with_min_interval_ms(0), |_| {}),
        run_scripted(l1_sub(), |_| {})
    );
}

/// Agent overriding only `on_start`, `on_l1` and `on_trade` (the rest are the trait defaults),
/// recording what `Ctx` exposes.
#[derive(Clone, Default)]
struct Probe {
    log: Rc<RefCell<Vec<String>>>,
}

impl AgentLogic for Probe {
    fn on_start(&mut self, _t: i64, ctx: &mut Ctx) {
        let before = ctx.subscriptions().list().len();
        ctx.subscribe(l1_sub().with_min_interval_ms(3));
        ctx.subscribe(Subscribe::new(Arc::from(SYM), MarketDataKind::Trades, None));
        let l = ctx.latency().expect("random sampler");
        self.log.borrow_mut().push(format!(
            "start subs={before} in={:?} out={:?} ref={}",
            l.inbound,
            l.outbound,
            ctx.reference_latency().is_some()
        ));
    }
    fn on_l1(&mut self, q: &L1Quote, ctx: &mut Ctx) {
        let s = ctx.subscriptions();
        self.log.borrow_mut().push(format!(
            "l1 {:?} subs={:?} l1={} trades={} ref={} min={} po={} ord={}",
            q.bid_price,
            s.list(),
            s.is_subscribed(MarketDataKind::L1, SYM),
            s.is_subscribed(MarketDataKind::Trades, SYM),
            s.is_subscribed(MarketDataKind::ReferenceTrades, SYM),
            s.l1_min_interval_ns,
            s.l1_price_changes_only,
            s.ordered_market_data
        ));
    }
    fn on_trade(&mut self, t: &PublicTrade, _ctx: &mut Ctx) {
        self.log.borrow_mut().push(format!("trade {} {}", t.price, t.quantity));
    }
}

#[test]
fn ctx_exposes_latency_and_subscriptions_and_defaults_dispatch() {
    let probe = Probe::default();
    let log = probe.log.clone();
    let mut c = cfg(1234);
    c.ordered_market_data = true;
    let mut k = world(Agent::Dyn(Box::new(probe)), c);
    drive(&mut k);
    let log = log.borrow();
    assert_eq!(log[0], "start subs=0 in=Constant(1234) out=Constant(1234) ref=false");
    let l1: Vec<&String> = log.iter().filter(|s| s.starts_with("l1 ")).collect();
    assert!(!l1.is_empty());
    assert!(
        l1[0].ends_with(
            r#"subs=[(L1, "BTCUSDT"), (Trades, "BTCUSDT")] l1=true trades=true ref=false min=3000000 po=false ord=true"#
        ),
        "{}",
        l1[0]
    );
    assert!(
        log.iter().any(|s| s.starts_with("trade ")),
        "on_trade reached through the default on_market_data"
    );
    // execution reports / timers: defaults are no-ops (the probe never submits; nothing to check
    // beyond not panicking). Reports of the maker are its own.
}
