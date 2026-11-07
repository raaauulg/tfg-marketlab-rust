# Contributing to MarketLab

Thank you for your interest. MarketLab is research software maintained by one person, so reviews can take
a while; small, focused changes are the easiest to merge. Questions and design ideas are best raised in an
issue before writing a lot of code.

## Build and test

You need a stable Rust toolchain (the minimum supported version is in `rust-version` of `Cargo.toml`).

```sh
cargo build --release                       # release build (what the benchmarks use)
cargo test --workspace                      # unit, integration, regression and doc tests
cargo fmt --all --check                     # formatting (rustfmt.toml)
cargo clippy --workspace --all-targets -- -D warnings
RUSTDOCFLAGS="-D warnings" cargo doc --workspace --no-deps
```

CI runs these checks (`.github/workflows/ci.yml`), with `--locked`, plus a check build on the minimum supported Rust
version. The full test suite takes a few minutes in
debug mode; while iterating, `cargo test -p <crate>` is faster.

## The determinism rule

The central guarantee of the project is that the same configuration and seed produce the same event-log
hash, bit for bit (see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)). Therefore:

- Do not store floating-point values in engine, exchange or kernel state, the event log or accounts.
  Prices are integer ticks, quantities integer lots, time integer nanoseconds. Transient floats are
  acceptable only when they are quantised to an integer in the same expression (for example a sampled
  delay).
- Never read the wall clock inside a simulation, and never draw random numbers from anything but the
  entity streams in `marketlab_core::rng` (`BuildContext::strategy_rng()` for agents).
- Do not iterate over hash maps in an order-dependent way; keep draw order and event order stable.
- Any change to `marketlab-core`, the kernel or a built-in agent must keep the regression hashes in
  `crates/marketlab-cli/tests/regression.rs` and the other exact-hash tests unchanged. If a change
  legitimately alters behaviour, say so explicitly in the pull request, explain why, and update the
  pinned values in the same commit. A hash change that is not intended is a bug.
- Refactors (renames, extracted functions, documentation) must leave every hash untouched.

## Adding an agent

Agents are added outside the core through `AgentBuilder` and `AgentRegistry`; see
[docs/EXTENDING.md](docs/EXTENDING.md) and `examples/custom-agent`. If you contribute a new built-in agent,
add tests that pin its behaviour (a short seeded run with a pinned `log_hash` is enough), document every
parameter, and add a configuration under `configs/`.

## Style and documentation

- `cargo fmt` and clippy without warnings. Crates use `#![warn(missing_docs)]`: every public item needs a
  doc comment; public functions returning `Result` document `# Errors`, those that can panic `# Panics`.
- Keep comments in English and explain why, not what.
- Examples in documentation must compile; prefer runnable doctests, use `no_run` only when files are needed.
- Do not commit market data or run outputs (`runs/`, `data/replay/` are git-ignored). Do not add data whose
  licence does not allow redistribution.

## Commits and pull requests

Use [Conventional Commits](https://www.conventionalcommits.org/): `feat:`, `fix:`, `docs:`, `test:`,
`refactor:`, `perf:`, `ci:`, `chore:`, optionally with a scope such as `feat(host):`. One logical change per
commit. Update `CHANGELOG.md` under `[Unreleased]` for user-visible changes.

## Licence

MarketLab is source-available under the PolyForm Noncommercial License 1.0.0 (code, [LICENSE](LICENSE)) and
CC BY-NC 4.0 (documentation and figures, [LICENSE-DOCS](LICENSE-DOCS)). By submitting a contribution you license it under the same terms
as the files it changes, and you grant the copyright holder a perpetual, irrevocable, worldwide licence to use,
modify, sublicense and relicense it, including under commercial terms, as for the rest of the project. If you cannot agree to this, please open an issue before
writing code.
