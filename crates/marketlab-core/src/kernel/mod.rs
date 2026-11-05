//! Deterministic event kernel (queue, latency, subscriptions, log, feeds, agent interface).

pub mod actions;
pub mod agent;
pub mod feed;
#[allow(clippy::module_inception)] // the type-bearing module keeps the name of its layer
pub mod kernel;
pub mod latency;
pub mod log;
pub mod queue;
pub mod subscriptions;

pub use actions::*;
pub use agent::{Agent, AgentLogic, AgentSubscriptions, Ctx, DynAgent, ScriptedAgent, Seen, SubscriberLists};
pub use feed::ReferenceFeed;
pub use kernel::{CallKind, ExchangeTap, HostConfig, Kernel, KernelError, WithdrawalRecord};
pub use latency::{Dir, LatencyDist, LatencyProfile, LatencySource, RandomLatency, Sampler, ScriptedLatency};
pub use log::{EventLog, LogKind, LogPayload, LogRecord, LogSink, LogSummary};
pub use queue::{EventQueue, Message, Payload, TimeTravelError};
