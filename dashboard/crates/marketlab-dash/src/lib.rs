//! Server of the MarketLab interactive terminal.
//!
//! * [`wire`]: the messages of the feed protocol `mlf/1` and their MessagePack encoding;
//! * [`framer`]: what the observer of a world queued in each quantum, turned into frames;
//! * [`engine`]: a world, its framer and the low-cadence block, one quantum per call;
//! * [`hub`]: publication, continuous recording and history of a session;
//! * [`recording`]: the `.mlrec` format;
//! * [`session`]: the simulation thread of a live session and its pacing;
//! * [`guard`]: the seal guard every input goes through;
//! * [`settings`]: `dashboard.toml` and the presets;
//! * [`server`]: the HTTP API, the WebSocket and the static front end;
//! * [`cli`]: the `serve`, `record` and `pace` commands.

#![warn(missing_docs)]

pub mod cli;
pub mod engine;
pub mod framer;
pub mod guard;
pub mod hub;
pub mod recording;
pub mod server;
pub mod session;
pub mod settings;
pub mod wire;
