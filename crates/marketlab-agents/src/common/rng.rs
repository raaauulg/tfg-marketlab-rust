//! Random-number interface of the agents: the [`Draws`] trait, the real generator and a scripted one.

use marketlab_core::types::Side;
use rand_distr::{Exp1, StandardNormal};
use rand_xoshiro::Xoshiro256PlusPlus;
use std::sync::{Arc, Mutex};

/// The per-entity real generator.
pub type Rng = Xoshiro256PlusPlus;

/// The random-number interface of the agents. Every draw of an agent goes through one of these
/// methods, named after the numpy `Generator` method that makes the same draw (`random`,
/// `exponential`, `uniform`, `lognormal`, `integers`), so that a scripted source can check
/// method and parameters against a recording of a numpy-based reference.
/// The real implementation (the `Xoshiro256PlusPlus` stream) is the default methods; the
/// scripted one overrides every method.
pub trait Draws {
    /// `rng.random()`: uniform in `[0, 1)`.
    fn random(&mut self) -> f64;
    /// Standard normal (the kernel of `lognormal`).
    fn standard_normal(&mut self) -> f64;
    /// Standard exponential (the kernel of `exponential`).
    fn standard_exponential(&mut self) -> f64;
    /// `rng.integers(n)`: uniform in `0..n`.
    fn integers(&mut self, n: usize) -> usize;
    /// `rng.uniform(low, high)`.
    fn uniform(&mut self, low: f64, high: f64) -> f64 {
        low + (high - low) * self.random()
    }
    /// `rng.integers(low, high)`: uniform in `low..high` (scripted as method `integers`, args
    /// `[low, high]`).
    fn integers_range(&mut self, low: i64, high: i64) -> i64 {
        low + self.integers((high - low) as usize) as i64
    }
    /// `rng.integers(0, 1 << 64, dtype=np.uint64)`: one raw 64-bit word (scripted as method
    /// `integers_u64`, no args, value in `RngCall::raw`).
    fn next_u64(&mut self) -> u64;
    /// `rng.lognormal(mean, sigma)`.
    fn lognormal(&mut self, mean: f64, sigma: f64) -> f64 {
        (mean + sigma * self.standard_normal()).exp()
    }
    /// `rng.exponential(scale)`.
    fn exponential(&mut self, scale: f64) -> f64 {
        self.standard_exponential() * scale
    }
}

impl Draws for Xoshiro256PlusPlus {
    #[inline]
    fn random(&mut self) -> f64 {
        rand::Rng::random::<f64>(self)
    }
    #[inline]
    fn standard_normal(&mut self) -> f64 {
        rand::Rng::sample(self, StandardNormal)
    }
    #[inline]
    fn standard_exponential(&mut self) -> f64 {
        rand::Rng::sample(self, Exp1)
    }
    #[inline]
    fn integers(&mut self, n: usize) -> usize {
        rand::Rng::random_range(self, 0..n)
    }
    #[inline]
    fn next_u64(&mut self) -> u64 {
        rand::RngCore::next_u64(self)
    }
}

/// One recorded call of the reference generator: method, arguments and returned value.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct RngCall {
    /// Name of the generator method.
    pub method: String,
    /// Arguments of the call.
    pub args: Vec<f64>,
    /// Returned value.
    pub value: f64,
    /// The exact value of a 64-bit draw (`integers_u64`), which `value: f64` cannot hold.
    pub raw: Option<u64>,
}

#[derive(Debug, Default)]
struct ScriptState {
    calls: std::collections::VecDeque<RngCall>,
    /// Calls served since the last `load` (for the failure messages).
    served: usize,
    context: String,
}

/// A scripted randomness source: serves the recorded values of a reference run and CHECKS that the
/// method and the parameters requested by the agent are exactly those the reference used (panics
/// with the context otherwise). Handles share the script (clone one to keep it after handing the
/// other to an agent).
#[derive(Clone, Debug, Default)]
pub struct ScriptedRng {
    st: Arc<Mutex<ScriptState>>,
}

impl ScriptedRng {
    /// Creates an empty script.
    pub fn new() -> Self {
        Self::default()
    }

    /// Replace the pending script (and the context shown in the failure messages).
    ///
    /// # Panics
    /// Panics only if an internal invariant is broken (an `unwrap` or `expect` on a value guaranteed by earlier validation, or a poisoned lock); this indicates a bug, not invalid input.
    pub fn load(&self, context: &str, calls: Vec<RngCall>) {
        let mut s = self.st.lock().unwrap();
        s.calls = calls.into();
        s.served = 0;
        s.context = context.to_string();
    }

    /// Recorded calls not yet requested by the agent.
    ///
    /// # Panics
    /// Panics only if an internal invariant is broken (an `unwrap` or `expect` on a value guaranteed by earlier validation, or a poisoned lock); this indicates a bug, not invalid input.
    pub fn remaining(&self) -> usize {
        self.st.lock().unwrap().calls.len()
    }

    /// The context string shown in failure messages.
    ///
    /// # Panics
    /// Panics only if an internal invariant is broken (an `unwrap` or `expect` on a value guaranteed by earlier validation, or a poisoned lock); this indicates a bug, not invalid input.
    pub fn context(&self) -> String {
        self.st.lock().unwrap().context.clone()
    }

    fn take(&self, method: &str, args: &[f64]) -> f64 {
        self.take_call(method, args).value
    }

    fn take_call(&self, method: &str, args: &[f64]) -> RngCall {
        let mut s = self.st.lock().unwrap();
        let ctx = s.context.clone();
        let n = s.served;
        let Some(c) = s.calls.pop_front() else {
            panic!("{ctx}: rng call #{n} {method}{args:?} requested but the recording has no more draws");
        };
        s.served += 1;
        let same_args = c.args.len() == args.len() && c.args.iter().zip(args).all(|(a, b)| a == b);
        if c.method != method || !same_args {
            panic!(
                "{ctx}: rng call #{n}: agent asked {method}{args:?}, recording has {}{:?}",
                c.method, c.args
            );
        }
        c
    }
}

impl Draws for ScriptedRng {
    fn random(&mut self) -> f64 {
        self.take("random", &[])
    }
    fn standard_normal(&mut self) -> f64 {
        self.take("standard_normal", &[])
    }
    fn standard_exponential(&mut self) -> f64 {
        self.take("standard_exponential", &[])
    }
    fn integers(&mut self, n: usize) -> usize {
        self.take("integers", &[n as f64]) as usize
    }
    fn uniform(&mut self, low: f64, high: f64) -> f64 {
        self.take("uniform", &[low, high])
    }
    fn lognormal(&mut self, mean: f64, sigma: f64) -> f64 {
        self.take("lognormal", &[mean, sigma])
    }
    fn exponential(&mut self, scale: f64) -> f64 {
        self.take("exponential", &[scale])
    }
    fn integers_range(&mut self, low: i64, high: i64) -> i64 {
        self.take("integers", &[low as f64, high as f64]) as i64
    }
    fn next_u64(&mut self) -> u64 {
        let c = self.take_call("integers_u64", &[]);
        c.raw
            .unwrap_or_else(|| panic!("integers_u64 call recorded without its raw value"))
    }
}

/// The generator an agent owns: the real stream, or a scripted one (exact verification against a
/// recording). Cloneable like the agents that hold it.
#[derive(Clone, Debug)]
pub enum AgentRng {
    /// The real deterministic stream.
    Real(Rng),
    /// A scripted source (exact verification against a recording).
    Scripted(ScriptedRng),
}

impl From<Rng> for AgentRng {
    fn from(r: Rng) -> Self {
        AgentRng::Real(r)
    }
}

impl From<ScriptedRng> for AgentRng {
    fn from(r: ScriptedRng) -> Self {
        AgentRng::Scripted(r)
    }
}

impl Draws for AgentRng {
    #[inline]
    fn random(&mut self) -> f64 {
        match self {
            AgentRng::Real(r) => Draws::random(r),
            AgentRng::Scripted(s) => s.random(),
        }
    }
    #[inline]
    fn standard_normal(&mut self) -> f64 {
        match self {
            AgentRng::Real(r) => r.standard_normal(),
            AgentRng::Scripted(s) => s.standard_normal(),
        }
    }
    #[inline]
    fn standard_exponential(&mut self) -> f64 {
        match self {
            AgentRng::Real(r) => r.standard_exponential(),
            AgentRng::Scripted(s) => s.standard_exponential(),
        }
    }
    #[inline]
    fn integers(&mut self, n: usize) -> usize {
        match self {
            AgentRng::Real(r) => Draws::integers(r, n),
            AgentRng::Scripted(s) => s.integers(n),
        }
    }
    #[inline]
    fn uniform(&mut self, low: f64, high: f64) -> f64 {
        match self {
            AgentRng::Real(r) => r.uniform(low, high),
            AgentRng::Scripted(s) => s.uniform(low, high),
        }
    }
    #[inline]
    fn lognormal(&mut self, mean: f64, sigma: f64) -> f64 {
        match self {
            AgentRng::Real(r) => r.lognormal(mean, sigma),
            AgentRng::Scripted(s) => s.lognormal(mean, sigma),
        }
    }
    #[inline]
    fn exponential(&mut self, scale: f64) -> f64 {
        match self {
            AgentRng::Real(r) => r.exponential(scale),
            AgentRng::Scripted(s) => s.exponential(scale),
        }
    }
    #[inline]
    fn integers_range(&mut self, low: i64, high: i64) -> i64 {
        match self {
            AgentRng::Real(r) => r.integers_range(low, high),
            AgentRng::Scripted(s) => s.integers_range(low, high),
        }
    }
    #[inline]
    fn next_u64(&mut self) -> u64 {
        match self {
            AgentRng::Real(r) => Draws::next_u64(r),
            AgentRng::Scripted(s) => s.next_u64(),
        }
    }
}

/// `rng.random()`: uniform in `[0, 1)`.
#[inline]
pub fn u01<R: Draws + ?Sized>(rng: &mut R) -> f64 {
    rng.random()
}

/// Standard normal draw.
#[inline]
pub fn std_normal<R: Draws + ?Sized>(rng: &mut R) -> f64 {
    rng.standard_normal()
}

/// Fair side draw: `random() < 0.5 ? BUY : SELL` (one draw).
#[inline]
pub fn draw_side<R: Draws + ?Sized>(rng: &mut R) -> Side {
    if rng.random() < 0.5 {
        Side::Buy
    } else {
        Side::Sell
    }
}
