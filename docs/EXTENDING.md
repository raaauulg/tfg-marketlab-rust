# Writing your own agent

MarketLab is built so that you can add an agent type **without touching the core**: you write a small crate
that depends on `marketlab-core` and `marketlab-host`, register your agent under a name, and use that name as
`type:` in the simulation YAML. This guide walks through the complete, tested example in
[`examples/custom-agent`](../examples/custom-agent) (`BackgroundQuoter`, a background liquidity provider).
Every code excerpt below is copied verbatim from
[`examples/custom-agent/src/lib.rs`](../examples/custom-agent/src/lib.rs); `// ...` marks omitted lines.

Read [ARCHITECTURE.md](ARCHITECTURE.md) first if you want the big picture, and
[CONFIGURATION.md](CONFIGURATION.md) for the YAML reference.

## The five steps

| Step | What you write | Where |
|---|---|---|
| 1 | the parameters of your group and a strict parser | `BackgroundQuoterParams` |
| 2 | the agent: an `AgentLogic` implementation | `BackgroundQuoter` |
| 3 | the builder that connects the type name to the agent: `AgentBuilder` | `BackgroundQuoterBuilder` |
| 4 | a binary that registers the builder and starts the stock command line | `src/bin/marketlab-custom-agent.rs` |
| 5 | a YAML group of your type, then run and test | `configs/examples/custom-agent.yaml` |

### Setting up the crate

```toml
[dependencies]
marketlab-core = { git = "https://github.com/OWNER/marketlab" }
marketlab-host = { git = "https://github.com/OWNER/marketlab" }
anyhow = "1"
serde_json = "1"
rand = "0.9"
rand_xoshiro = "0.7"
```

(Replace `OWNER` with the real repository path. The example lives inside this workspace and uses `workspace = true` and path dependencies instead.)

## Step 1: the parameters

A group of your type is written in the YAML with a free-form `params` mapping. The host hands it to your code
untouched, as a `serde_json::Value`, so **you** define and validate the keys. Parse strictly: reject unknown
keys, missing keys and out-of-range values with an error that names the key.

```yaml
- name: bg-quoter
  type: BackgroundQuoter       # the name you register in step 3
  count: 5
  latency: default
  initial_balance: {quote: 60000, base_notional: 60000}
  params:
    wakeup_rate_per_s: 0.5
    offset_bps: 2.0
    stale_bps: 1.0
    size_notional: 300
    max_open_orders: 4
    l1_min_interval_ms: 50
```

`name`, `count`, `latency` (a profile from the `latency:` section) and `initial_balance` are handled by the
host like for any built-in group; `initial_balance` is written in USDT (`quote`) and USDT notional of base
asset (`base_notional`). The parameters live in a plain struct:

```rust
pub struct BackgroundQuoterParams {
    /// Wake-up rate of the Poisson process, per second.
    pub wakeup_rate_per_s: f64,
    /// Distance of a new order from the mid, in basis points.
    pub offset_bps: f64,
    // ...
    /// Maximum number of resting orders per agent.
    pub max_open_orders: usize,
    /// Per-subscription L1 conflation interval, in milliseconds (0 = none).
    pub l1_min_interval_ms: i64,
}
```

and `BackgroundQuoterParams::parse(&Value)` builds it, failing with messages such as
`params.offset_bps must be >= 0` or `unknown params key(s) [...]; accepted keys: [...]`.

Floats are fine here: parameters live at the edge. What must never be a float is the state the engine sees:
prices (integer ticks), quantities (integer lots) and time (integer nanoseconds).

## Step 2: the agent

An agent implements `marketlab_core::kernel::AgentLogic`. The kernel calls its callbacks; the agent answers by
pushing actions through the `Ctx` it receives. All callbacks have empty default bodies, so you override only
what you need.

| Callback | Called when |
|---|---|
| `on_start(t_ns, ctx)` | once, at the start of the run (subscribe and arm the first timer here) |
| `on_timer(timer_id, t_ns, ctx)` | a timer armed with `ctx.set_timer` fired |
| `on_l1(quote, ctx)` | a best bid/ask update of your symbol (after your conflation filters) |
| `on_trade(trade, ctx)` | a public trade (needs a `Trades` subscription) |
| `on_l2(delta, ctx)` | an L2 book delta (needs an `L2` subscription with an interval) |
| `on_reference_trade(trade, ctx)` | a print of the exogenous reference perpetual feed |
| `on_execution_report(report, ctx)` | a report about one of your own orders (accepted, filled, canceled, rejected...) |

`on_market_data` is the generic entry point that dispatches to the per-kind callbacks; override it only if you
want to see every event in one place.

The actions available through `Ctx`:

| Method | Effect |
|---|---|
| `ctx.subscribe(Subscribe)` | start receiving `L1`, `L2`, `Trades` or `ReferenceTrades` |
| `ctx.set_timer(id, delay_ns)` | one-shot timer; re-arm it in `on_timer` for a periodic process |
| `ctx.submit(SubmitOrder)` | place an order (limit, market, stop...; IOC/FOK/GTC; post-only) |
| `ctx.cancel(order_id)` | cancel a resting order |
| `ctx.push(Action::Amend { .. })` | amend quantity and/or price of a resting order |

Besides the action methods, `Ctx` carries `agent_id`, `now_ns`, `symbol`, `latency()` (the agent's own latency
profile), `subscriptions()` and `account()`.

The start of `BackgroundQuoter` subscribes to L1 quotes, with its own conflation, and arms its first wake-up:

```rust
impl marketlab_core::kernel::AgentLogic for BackgroundQuoter {
    fn on_start(&mut self, _t: i64, ctx: &mut Ctx) {
        let mut sub = Subscribe::new(ctx.symbol.clone(), MarketDataKind::L1, None).price_changes_only();
        if self.p.l1_min_interval_ms > 0 {
            sub = sub.with_min_interval_ms(self.p.l1_min_interval_ms);
        }
        ctx.subscribe(sub);
        let d = self.next_delay_ns();
        ctx.set_timer(self.timer.clone(), d);
        // ...
    }
```

Its timer callback draws the next wake-up, and places a resting limit order a few basis points from the mid:

```rust
    fn on_timer(&mut self, _id: &str, _t: i64, ctx: &mut Ctx) {
        let d = self.next_delay_ns();
        ctx.set_timer(self.timer.clone(), d);
        self.diag.borrow_mut().wakeups += 1;
        let Some(mid2) = self.mid2 else { return };
        if self.resting.len() >= self.p.max_open_orders {
            return;
        }
        let buy = self.rng.random::<bool>();
        let mid = mid2.div_euclid(2);
        let off = self.units.bps_to_ticks_at(mid, self.p.offset_bps).max(1);
        let price = if buy { mid - off } else { mid + off + mid2.rem_euclid(2) };
        if price <= 0 {
            return;
        }
        let qty = self
            .units
            .lots_for_notional(self.p.size_notional, price)
            .max(self.units.min_sendable_lots(price));
        // ...
        ctx.submit(SubmitOrder {
            client_order_id: cid.clone(),
            symbol: self.symbol.clone(),
            side: if buy { Side::Buy } else { Side::Sell },
            otype: OrderType::Limit,
            quantity: qty,
            price: Some(price),
            stop_price: None,
            time_in_force: Some(TimeInForce::Gtc),
            post_only: false,
            stp_mode: None,
        });
```

Notes that apply to every agent:

- **Integer units.** `mid2` is `bid + ask` (twice the mid, in integer ticks) so that the mid never needs a
  float. `Units` (see below) converts basis points and USDT notionals to ticks and lots; its helpers use a
  transient float that is quantised in the same expression. The wake-up delay is the same pattern:

  ```rust
      fn next_delay_ns(&mut self) -> i64 {
          let u: f64 = self.rng.random::<f64>();
          ((-(1.0 - u).ln() / self.p.wakeup_rate_per_s) * 1e9)
              .round_ties_even()
              .max(1.0) as i64
      }
  ```

- **Randomness.** Draw only from the RNG the builder gives you (`BuildContext::strategy_rng()`), never from
  `thread_rng`, the clock or anything unseeded. The stream is derived from the seed, the group name and the
  replica index, so adding or removing other groups does not change your agent's draws. Keep the draw order
  stable: changing it changes the hash.
- **No peeking.** Agents act on what they receive through callbacks, which arrive after the simulated network
  latency. `Ctx::exchange` is a read-only view of the exchange, but reading it bypasses that latency; use it
  for tests and diagnostics, not for decisions.
- **Order ids.** Keep client order ids unique per agent (the example uses `scb-<agent id>-<n>`). The exchange
  assigns the `order_id` you need for cancels; you learn it from the `Accepted` execution report.
- **State must be `Clone`.** `AgentLogic + Clone` makes your type a `DynAgent` the kernel can host and
  checkpoint. Shared diagnostics use `Rc<RefCell<..>>` (see the builder).
- **Rejected cancels.** A cancel can be rejected if the order traded first; the example handles this in
  `on_execution_report`, which is worth reading as a template.

Observation-only state (counters, diagnostics) must never feed back into decisions, otherwise adding a
diagnostic would change the simulation.

## Step 3: the builder

An `AgentBuilder` ties the type name to the agent:

```rust
impl AgentBuilder for BackgroundQuoterBuilder {
    fn validate_params(&self, _group: &str, params: &Value) -> Result<CustomGroupInfo> {
        BackgroundQuoterParams::parse(params)?;
        Ok(Default::default())
    }

    fn build(&mut self, ctx: &BuildContext) -> Result<Box<dyn DynAgent>> {
        let p = Arc::new(BackgroundQuoterParams::parse(ctx.params())?);
        let diag: DiagHandle = Default::default();
        self.diags.push((ctx.agent_id, ctx.group.name.clone(), diag.clone()));
        Ok(Box::new(BackgroundQuoter::new(
            ctx.agent_id,
            ctx.symbol(),
            p,
            ctx.units,
            ctx.strategy_rng(),
            diag,
        )))
    }
```

- `validate_params` runs when the configuration is loaded: a bad parameter fails before anything is built.
  Its `CustomGroupInfo` can declare that the group consumes the reference perpetual feed.
- `build` is called once per replica, in agent-id order, with a `BuildContext`: the raw `params()`, the
  `symbol()`, the `units` (conversions to ticks and lots), `strategy_rng()` and `rng(stream)`, the
  `start_price_ticks()`, `duration_ns()`, the group's `latency_profile()`, and the shared `fundamental()` and
  `replay()` tape if you override `needs_fundamental()`.
- `manifest_extra` and `write_extra_outputs` are optional hooks that run after the run: the example uses them
  to add a `background_quoter` entry to `manifest.json` and a `background_quoter.json` file to the run
  directory.

### Registering

```rust
pub fn register(registry: &mut AgentRegistry) -> Result<()> {
    registry.register(TYPE_NAME, Box::new(BackgroundQuoterBuilder::default()))
}
```

`register` fails if the name is already taken (built-in names included). The registry always contains the
built-in types (`ZeroIntelligenceAgent`, `NoiseTrader`, `Fundamentalist`, `Chartist`, `MarketMaker`,
`RestingPopulation`, `event_taker`).

## Step 4: the binary

The binary is the stock command line with one extra registration (`src/bin/marketlab-custom-agent.rs`):

```rust
fn main() -> anyhow::Result<()> {
    let mut registry = marketlab_host::AgentRegistry::new();
    marketlab_example_custom_agent::register(&mut registry)?;
    marketlab_host::cli::main_with(registry)
}
```

(That excerpt is from the binary, not from `lib.rs`.) Without the registration the type is unknown and the
plain `marketlab` binary rejects the configuration:

```text
population group "bg-quoter": unknown agent type "BackgroundQuoter"; valid types: ["Chartist", "Fundamentalist", ...]
```

If you also want the reference-model behaviours, use `marketlab_host::cli::main_with_ext(registry, ext_registry)`.
You can instead embed a simulation in your own program with `marketlab_host::run_simulation` (see the `marketlab-host`
crate documentation).

## Step 5: configure and run

Add a group with your type to a copy of a configuration. The example,
[`configs/examples/custom-agent.yaml`](../configs/examples/custom-agent.yaml), is `configs/sim/default.yaml`
plus the `bg-quoter` group at the end. Run it with your binary:

```sh
cargo run --release -p marketlab-example-custom-agent -- \
    sim run --config configs/examples/custom-agent.yaml --duration 20s --seed 1 --out runs
```

The run directory gets the usual files plus `background_quoter.json` (the counters of the five agents:
wake-ups, orders submitted/accepted/cancelled, L1 quotes seen...), and the manifest a `background_quoter` key.

## Testing your agent

[`examples/custom-agent/tests/background_quoter.rs`](../examples/custom-agent/tests/background_quoter.rs)
shows a pattern worth copying:

- run the configuration in process (`run_simulation` with your registry) and assert that the agents act;
- run twice with the same seed and assert identical `log_hash` (determinism);
- check that bad parameters fail at configuration load with a message naming the key;
- pin the `log_hash` and `economic_hash` of a short seeded run. Any change in your logic that alters behaviour
  changes the pinned values, which is exactly how you notice.

```sh
cargo test -p marketlab-example-custom-agent
```

For fast unit tests of the agent alone, host it in a bare `Kernel` with a `ScriptedAgent` or your own agent and
drive it with `Kernel::run` (see the example in the `marketlab_core::kernel` documentation).

## Changing the behaviour of an existing group: the sidecar

If you do not need a new type but want to change how the agents of a **built-in** group decide, write a
behaviour sidecar next to the configuration, `<config>.ext.yaml` (or point `MARKETLAB_EXT` at a file):

```yaml
schema: marketlab-behaviours/1
groups:
  zi:    {behaviour: stale_cancel, cancel_band_ticks: [3, 10], left_behind_ticks: 3}
  noise: {behaviour: set_params, set_params: {min_notional_buffer: {dist: empirical, quantiles: [0.0, 0.01, 0.1]}}}
```

Each key under `groups` is a population group of the main configuration. The group keeps its hosting (agent ids,
latency, balances, fees, reference feed); only its strategy is replaced or wrapped. `set_params` is built in;
other behaviours are implementations of `marketlab_host::ExtBehaviour` registered in an `ExtRegistry`
(`marketlab-c99h1` registers four of them; its `register` function is the template). The sidecar is recorded in
the manifest (`extensions`, with its sha256) so a run always says which overlay produced it.

| You want to... | Implement | Register in |
|---|---|---|
| add a new `type:` | `AgentBuilder` | `AgentRegistry` |
| change the strategy of an existing group | `ExtBehaviour` | `ExtRegistry` |
