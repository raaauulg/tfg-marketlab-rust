//! Optional per-phase profiling counters (`--features prof`). Without the
//! feature every function is an empty `#[inline(always)]` stub, so the instrumented call sites in
//! the kernel and the log cost nothing. With it, phases accumulate `rdtsc` cycles (x86_64 only,
//! single-threaded) and `dump()` prints them to stderr at the end of a run. Never affects the
//! simulation.

#[cfg(feature = "prof")]
mod imp {
    use std::cell::RefCell;
    /// Number of phase counters.
    pub const N: usize = 24;
    /// Phase names, indexed like the counters.
    pub const NAMES: [&str; N] = [
        "run_loop",
        "queue_pop",
        "cb_l1",
        "cb_l2",
        "cb_trade",
        "cb_report",
        "cb_timer",
        "cb_ref",
        "log_record",
        "log_serialize",
        "log_sha",
        "log_chunk_push",
        "log_flush_parquet",
        "exchange_call",
        "fan_out",
        "fan_out_l1",
        "sched_outbound",
        "queue_push",
        "apply_actions",
        "tap_call",
        "cb_start",
        "unused",
        "lat_sample",
        "unused",
    ];
    thread_local! {
        static ACC: RefCell<([u64; N], [u64; N], Vec<u64>)> = RefCell::new(([0; N], [0; N], Vec::new()));
    }
    /// Current cycle counter (`rdtsc`).
    #[inline(always)]
    pub fn now() -> u64 {
        unsafe { core::arch::x86_64::_rdtsc() }
    }
    /// Adds the cycles elapsed since `t0` to phase `i`.
    #[inline(always)]
    pub fn add(i: usize, t0: u64) {
        let d = now().wrapping_sub(t0);
        ACC.with(|a| {
            let mut a = a.borrow_mut();
            a.0[i] += d;
            a.1[i] += 1;
        });
    }
    /// Adds the cycles elapsed since `t0` to a per-slot counter.
    #[inline(always)]
    pub fn add_slot(slot: usize, t0: u64) {
        let d = now().wrapping_sub(t0);
        ACC.with(|a| {
            let mut a = a.borrow_mut();
            if a.2.len() <= slot {
                a.2.resize(slot + 1, 0);
            }
            a.2[slot] += d;
        });
    }
    /// Records a wall-clock figure under `label`.
    pub fn wall(label: &str, secs: f64) {
        eprintln!("PROFWALL {label} {secs:.3}");
    }
    /// Prints the accumulated counters to stderr.
    pub fn dump() {
        ACC.with(|a| {
            let a = a.borrow();
            let tot = a.0[0].max(1) as f64;
            eprintln!("PROF phase cycles(M) pct_of_run_loop calls");
            for i in 0..N {
                if a.1[i] > 0 {
                    eprintln!(
                        "PROF {:22} {:>10.1} {:>6.1}% {:>12}",
                        NAMES[i],
                        a.0[i] as f64 / 1e6,
                        100.0 * a.0[i] as f64 / tot,
                        a.1[i]
                    );
                }
            }
            let s: Vec<String> = a.2.iter().map(|x| x.to_string()).collect();
            eprintln!("PROFSLOTS {}", s.join(","));
        });
    }
}

#[cfg(not(feature = "prof"))]
mod imp {
    /// Current cycle counter (always 0 without the `prof` feature).
    #[inline(always)]
    pub fn now() -> u64 {
        0
    }
    /// No-op without the `prof` feature.
    #[inline(always)]
    pub fn add(_i: usize, _t0: u64) {}
    /// No-op without the `prof` feature.
    #[inline(always)]
    pub fn add_slot(_slot: usize, _t0: u64) {}
    /// No-op without the `prof` feature.
    #[inline(always)]
    pub fn wall(_label: &str, _secs: f64) {}
    /// No-op without the `prof` feature.
    #[inline(always)]
    pub fn dump() {}
}

pub use imp::*;
