//! Registration of the C99H1 behaviours in the host's [`ExtRegistry`] and the adapters that connect
//! them to the host's `ExtBehaviour` trait: `relocating_mm`, `stale_cancel`, `reactive_splitter` and
//! `tape_follower`.

use crate::{DiagHandle, DynInner, ReactiveSplitter, RsParams, StaleCancel, StaleParams, TapeFollower, TfParams};
use anyhow::{anyhow, Result};
use marketlab_host::ext::*;
use serde_json::Value;
use std::rc::Rc;
use std::sync::Arc;

/// Registers the four behaviours of the reference model.
///
/// # Errors
/// Fails if one of them is already registered.
pub fn register(r: &mut ExtRegistry) -> Result<()> {
    r.register(Box::new(RelocatingMmBehaviour))?;
    r.register(Box::new(StaleCancelBehaviour))?;
    r.register(Box::new(ReactiveSplitterBehaviour))?;
    r.register(Box::new(TapeFollowerBehaviour))?;
    Ok(())
}

struct RelocatingMmAdapter(crate::relocating_mm::RelocatingMmHandle);
impl ExtDiag for RelocatingMmAdapter {
    fn diagnostics(&self) -> Vec<(String, i64)> {
        self.0.lock().unwrap().ext_diagnostics()
    }
    fn flow_fair(&self) -> Option<Value> {
        Some(crate::relocating_mm::flow_fair_json(&self.0))
    }
}

struct CounterDiag(DiagHandle);
impl ExtDiag for CounterDiag {
    fn diagnostics(&self) -> Vec<(String, i64)> {
        self.0.pairs().into_iter().map(|(k, v)| (k.to_string(), v)).collect()
    }
}

struct RelocatingMmBehaviour;
impl ExtBehaviour for RelocatingMmBehaviour {
    fn name(&self) -> &str {
        "relocating_mm"
    }
    fn build(&mut self, ctx: ExtBuildCtx<'_>) -> Result<ExtBuilt> {
        let (agent, h) = crate::relocating_mm::build_ext(ctx.group, ctx.spec, ctx.agent_id, ctx.agent_env, ctx.rng)?;
        Ok(ExtBuilt {
            agent,
            diag: Some(Rc::new(RelocatingMmAdapter(h))),
        })
    }
}

struct StaleCancelBehaviour;
impl ExtBehaviour for StaleCancelBehaviour {
    fn name(&self) -> &str {
        "stale_cancel"
    }
    fn stream(&self) -> &str {
        "fast_tracking"
    }
    fn validate(&self, _group: &str, spec: &Value) -> Result<()> {
        StaleParams::from_ext(spec).map(|_| ())
    }
    fn wraps_builtin(&self) -> bool {
        true
    }
    fn build(&mut self, ctx: ExtBuildCtx<'_>) -> Result<ExtBuilt> {
        let p = Arc::new(StaleParams::from_ext(ctx.spec)?);
        let inner = ctx
            .inner
            .ok_or_else(|| anyhow!("stale_cancel wraps the built-in agent"))?;
        let w = StaleCancel::new(DynInner(inner), p);
        let d = w.diag();
        Ok(ExtBuilt {
            agent: Box::new(w),
            diag: Some(Rc::new(CounterDiag(d))),
        })
    }
}

fn group_cfg<'a>(ctx: &'a ExtBuildCtx<'_>) -> Result<&'a marketlab_config::AgentGroupConfig> {
    ctx.env
        .config
        .population
        .iter()
        .find(|g| g.name == ctx.group.name)
        .ok_or_else(|| anyhow!("group {:?} not in the config population", ctx.group.name))
}

struct ReactiveSplitterBehaviour;
impl ExtBehaviour for ReactiveSplitterBehaviour {
    fn name(&self) -> &str {
        "reactive_splitter"
    }
    fn needs_reference_feed(&self, _g: &marketlab_config::ResolvedGroup, _s: &Value) -> bool {
        true
    }
    fn build(&mut self, ctx: ExtBuildCtx<'_>) -> Result<ExtBuilt> {
        let refsym = ctx.group.reference_feed_symbol.as_deref().or(ctx.feed_symbol);
        let p = Arc::new(RsParams::from_ext(ctx.spec, group_cfg(&ctx)?, ctx.agent_env, refsym)?);
        let a = ReactiveSplitter::new(ctx.agent_id, ctx.agent_env, p, ctx.rng);
        let d = a.diag();
        Ok(ExtBuilt {
            agent: Box::new(a),
            diag: Some(Rc::new(CounterDiag(d))),
        })
    }
}

struct TapeFollowerBehaviour;
impl ExtBehaviour for TapeFollowerBehaviour {
    fn name(&self) -> &str {
        "tape_follower"
    }
    fn build(&mut self, ctx: ExtBuildCtx<'_>) -> Result<ExtBuilt> {
        let p = Arc::new(TfParams::from_ext(ctx.spec, group_cfg(&ctx)?, ctx.agent_env)?);
        let a = TapeFollower::new(ctx.agent_id, ctx.agent_env, p, ctx.rng);
        let d = a.diag();
        Ok(ExtBuilt {
            agent: Box::new(a),
            diag: Some(Rc::new(CounterDiag(d))),
        })
    }
}
