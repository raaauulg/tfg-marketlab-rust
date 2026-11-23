//! Server of the MarketLab interactive terminal.
//!
//! * [`wire`]: the messages of the feed protocol `mlf/1` and their MessagePack encoding;
//! * [`framer`]: what the observer of a world queued in each quantum, turned into frames;
//! * [`engine`]: the worlds of a session (A and its twin B), their framers and the low-cadence block, one
//!   quantum per call, and the action log that reproduces them;
//! * [`params`]: the parameters a session can change and the ranges of the injections;
//! * [`refusal`]: the codes of a refused control message;
//! * [`hub`]: publication, continuous recording and history of a session;
//! * [`recording`]: the `.mlrec` format;
//! * [`session`]: the simulation thread of a live session, its pacing and its rebuilds;
//! * [`guard`]: the seal guard every input goes through;
//! * [`settings`]: `dashboard.toml` and the presets;
//! * [`server`]: the HTTP API, the WebSocket and the static front end;
//! * [`rerun`]: a recording replayed from its specification and action log (`verify --recording`);
//! * [`cli`]: the `serve`, `record` and `pace` commands.

#![warn(missing_docs)]

pub mod cli;
pub mod engine;
pub mod framer;
pub mod guard;
pub mod hub;
pub mod params;
pub mod recording;
pub mod refusal;
pub mod rerun;
pub mod server;
pub mod session;
pub mod settings;
pub mod wire;
